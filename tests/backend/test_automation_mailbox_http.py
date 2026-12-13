"""Actual loopback requests for device-bound mailbox transport, without task execution."""

from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock

from control_everything.http.remote_hub import build_server
from control_everything.integrations.remote_hub.automation_mailbox import AutomationMailbox
from control_everything.integrations.remote_hub.identity import HubError
from .test_remote_hub_support import A, B, bind, service

CLAIM = '/remote/desktop/automation/claim'
SELECTED = '/remote/desktop/automation/claim-selected'
ACK = '/remote/desktop/automation/ack'


class AutomationMailboxHTTPTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.hub = service(Path(temporary.name) / 'hub.db')
        self.hub.identities = Mock()
        self.hub.identities.authenticate.side_effect = HubError('invalid_identity', 401)
        self.device = bind(self.hub)
        self.token = self.device['control_token']
        self.mailbox = AutomationMailbox(self.hub.store)
        self.payload = {'kind': 'decision', 'task_id': 'task-a', 'decision_id': 'decision-a'}
        self.received = self.mailbox.receive(self.device['device_id'], self.device['generation'],
                                             'feishu:test-app', 'event-a', self.payload)
        self.selection = {'selection_version': 2, 'device_id': self.device['device_id'],
                          'generation': self.device['generation'], 'credential_revision': self.device['credential_revision'],
                          'expected_message_id': self.received['id'], 'event_id': 'event-a'}
        self.server = build_server(('127.0.0.1', 0), self.hub)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(self, path, body=None, *, token=None, headers=None, method='POST'):
        fields = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (token or self.token)}
        fields.update(headers or {})
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            connection.request(method, path, json.dumps(body if body is not None else {}), fields)
            response = connection.getresponse()
            return response.status, json.loads(response.read()), dict(response.getheaders())
        finally:
            connection.close()

    def inbox_row(self):
        with self.hub.store.transaction() as db:
            return dict(db.execute('SELECT * FROM automation_inbox WHERE id=?', (self.received['id'],)).fetchone())

    def test_selected_version_and_single_envelope_reuse_normal_ack(self):
        status, config, _ = self.request('/remote/desktop/config', method='GET')
        self.assertEqual(status, 200)
        self.assertIs(type(config['automation_claim_selected_version']), int)
        self.assertEqual(config['automation_claim_selected_version'], 2)
        self.assertNotIn('automation_claim_selected', config)
        status, data, headers = self.request(SELECTED, self.selection)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertEqual(set(data), {'message'})
        message = data['message']
        self.assertEqual(message, {'id': self.received['id'], 'source': 'feishu:test-app', 'event_id': 'event-a',
                                   'payload': self.payload, 'lease_id': self.inbox_row()['lease_id'],
                                   'lease_expires_at': self.hub.store.clock() + 30})
        self.assertEqual(self.request(SELECTED, self.selection)[:2], (200, {'message': None}))
        ack = {'message_id': message['id'], 'lease_id': message['lease_id']}
        self.assertEqual(self.request(ACK, ack)[:2], (200, {'id': message['id'], 'state': 'acknowledged'}))
        self.assertEqual(self.request(SELECTED, self.selection)[:2], (200, {'message': None}))
        self.hub.identities.authenticate.assert_not_called()

    def test_selected_requires_exact_version_and_fields_without_query(self):
        before = self.inbox_row()
        for name in self.selection:
            body = self.selection.copy()
            del body[name]
            self.assertEqual(self.request(SELECTED, body)[0], 400, name)
        self.assertEqual(self.request(SELECTED, dict(self.selection, limit=1))[0], 400)
        for name, values in (('selection_version', (True, 1, 3, 2.0, '2')),
                             ('generation', (True, 0, 1.0, '1')),
                             ('credential_revision', (True, -1, 1.0, '1')),
                             ('device_id', ('', 1, 'x' * 257)),
                             ('expected_message_id', ('', None, 'x' * 257)),
                             ('event_id', ('', [], 'x' * 257))):
            for value in values:
                self.assertEqual(self.request(SELECTED, {**self.selection, name: value})[0], 400, (name, value))
        for query in ('?', '?limit=1'):
            self.assertEqual(self.request(SELECTED + query, self.selection)[0], 400)
        self.assertEqual(self.inbox_row(), before)

    def test_selected_unsupported_methods_keep_device_http_behavior(self):
        before = self.inbox_row()
        for method in ('GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'):
            connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
            try:
                connection.request(method, SELECTED, headers={'Authorization': 'Bearer ' + self.token})
                response = connection.getresponse()
                content = response.read()
                self.assertEqual(response.status, 405 if method == 'GET' else 501, method)
                if method == 'HEAD':
                    self.assertEqual(content, b'')
            finally:
                connection.close()
        self.assertEqual(self.inbox_row(), before)

    def test_selected_requires_current_control_token_membership_and_binding(self):
        before = self.inbox_row()
        other = bind(self.hub, identity=B)
        self.assertEqual(self.request(SELECTED, self.selection, headers={'Authorization': ''})[0], 401)
        self.assertEqual(self.request(SELECTED, self.selection, token=other['control_token'])[0], 409)
        for name, value in (('device_id', other['device_id']), ('generation', self.device['generation'] + 1),
                            ('credential_revision', self.device['credential_revision'] + 1)):
            self.assertEqual(self.request(SELECTED, {**self.selection, name: value})[0], 409, name)
        self.hub.store.set_member(A, 'disabled')
        self.assertEqual(self.request(SELECTED, self.selection)[0], 403)
        self.hub.store.set_member(A)
        self.hub.store.mark_revoking(self.device['device_id'])
        self.assertEqual(self.request(SELECTED, self.selection)[0], 401)
        self.assertEqual(self.inbox_row(), before)

    def test_selected_and_ordinary_concurrent_claims_share_one_lease(self):
        def claim(path):
            return self.request(path, self.selection if path == SELECTED else {})

        with ThreadPoolExecutor(4) as workers:
            results = list(workers.map(claim, (SELECTED, CLAIM, SELECTED, CLAIM)))
        self.assertEqual([status for status, _, _ in results], [200] * 4)
        claimed = [data['message'] for _, data, _ in results if data['message'] is not None]
        self.assertEqual(len(claimed), 1)
        row = self.inbox_row()
        self.assertEqual((claimed[0]['id'], claimed[0]['lease_id']), (row['id'], row['lease_id']))
        self.assertEqual(row['lease_revision'], self.device['credential_revision'])

    def test_selected_storage_failure_is_not_an_empty_queue(self):
        before = self.inbox_row()
        with self.hub.store.transaction() as db:
            db.execute("CREATE TRIGGER reject_lease BEFORE UPDATE OF lease_id ON automation_inbox "
                       "BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END")
        self.assertEqual(self.request(SELECTED, self.selection)[:2], (503, {'error': 'hub_unavailable'}))
        self.assertEqual(self.inbox_row(), before)

    def test_claim_ack_and_idempotent_ack_use_device_credential(self):
        status, data, headers = self.request(CLAIM)
        self.assertEqual(status, 200)
        message = data['message']
        self.assertEqual((message['id'], message['payload']), (self.received['id'], self.payload))
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertNotIn('Access-Control-Allow-Origin', headers)
        self.assertNotIn('Set-Cookie', headers)
        body = {'message_id': message['id'], 'lease_id': message['lease_id']}
        for _ in range(2):
            self.assertEqual(self.request(ACK, body)[:2], (200, {'id': message['id'], 'state': 'acknowledged'}))
        self.assertEqual(self.request(CLAIM)[:2], (200, {'message': None}))
        self.hub.identities.authenticate.assert_not_called()

    def test_forged_identity_and_cookie_do_not_replace_device_token(self):
        for headers in ({'Authorization': ''}, {'Authorization': 'Bearer wrong-token'},
                        {'Authorization': '', 'Cookie': 'forged', 'X-Auth-Request-User': A.sub,
                         'X-CE-Route-Proof': self.hub.route_proof}):
            self.assertEqual(self.request(CLAIM, headers=headers)[0], 401)
        self.assertIsNotNone(self.request(CLAIM)[1]['message'])

    def test_strict_post_bodies_and_query_rejection_do_not_claim(self):
        for body in ({'device_id': self.device['device_id']}, {'command': 'not-executed'}, ['not-object']):
            self.assertEqual(self.request(CLAIM, body)[0], 400)
        for path in (CLAIM + '?', CLAIM + '?token=wrong'):
            self.assertEqual(self.request(path)[0], 400)
        self.assertEqual(self.request(CLAIM, method='GET')[0], 405)
        self.assertEqual(self.request(ACK, {'message_id': self.received['id']})[0], 400)
        self.assertEqual(self.request(CLAIM, headers={'Content-Type': 'text/plain'})[0], 415)
        self.assertIsNotNone(self.request(CLAIM)[1]['message'])

    def test_foreign_device_cannot_read_or_ack_message(self):
        other = bind(self.hub, identity=B)
        self.assertEqual(self.request(CLAIM, token=other['control_token'])[:2], (200, {'message': None}))
        message = self.request(CLAIM)[1]['message']
        body = {'message_id': message['id'], 'lease_id': message['lease_id']}
        self.assertEqual(self.request(ACK, body, token=other['control_token'])[0], 409)
        self.assertEqual(self.request(ACK, body)[0], 200)

    def test_revocation_between_claim_and_ack_rejects_both_operations(self):
        message = self.request(CLAIM)[1]['message']
        self.hub.store.mark_revoking(self.device['device_id'])
        self.assertEqual(self.request(ACK, {'message_id': message['id'], 'lease_id': message['lease_id']})[0], 401)
        self.assertEqual(self.request(CLAIM)[0], 401)

    def test_concurrent_http_claims_return_only_one_lease(self):
        with ThreadPoolExecutor(4) as workers:
            results = list(workers.map(lambda _: self.request(CLAIM), range(4)))
        self.assertEqual([status for status, _, _ in results], [200] * 4)
        self.assertEqual(sum(result['message'] is not None for _, result, _ in results), 1)

    def test_failure_to_persist_ack_reports_unavailable_and_leaves_pending(self):
        message = self.request(CLAIM)[1]['message']
        with self.hub.store.transaction() as db:
            db.execute("CREATE TRIGGER reject_ack BEFORE UPDATE OF acknowledged_at ON automation_inbox "
                       "BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END")
        body = {'message_id': message['id'], 'lease_id': message['lease_id']}
        self.assertEqual(self.request(ACK, body)[:2], (503, {'error': 'hub_unavailable'}))
        with self.hub.store.transaction() as db:
            self.assertIsNone(db.execute('SELECT acknowledged_at FROM automation_inbox').fetchone()[0])
            db.execute('DROP TRIGGER reject_ack')
        self.assertEqual(self.request(ACK, body)[0], 200)
