"""Synthetic producer requests over the real HTTP and SQLite boundaries."""
import hashlib
import json
import os
import sys
import copy
from pathlib import Path
import unittest
from . import test_automation_mailbox_http as mailbox_tests
CLAIM, ACK = mailbox_tests.CLAIM, mailbox_tests.ACK

RECEIVE = '/remote/producer/automation/receive'


class AutomationProducerHTTPTests(unittest.TestCase):
    request = mailbox_tests.AutomationMailboxHTTPTests.request
    stop = mailbox_tests.AutomationMailboxHTTPTests.stop
    def setUp(self):
        mailbox_tests.AutomationMailboxHTTPTests.setUp(self)
        self.producer_token = 'synthetic-producer-' + 'a' * 43
        self.config = dict(producer_id='producer-a', token_sha256=hashlib.sha256(self.producer_token.encode()).hexdigest(),
                           channel_account_id='channel-a', app_id='app-a', chat_id='chat-a',
                           device_id=self.device['device_id'], generation=self.device['generation'], project_id='project-a')
        from control_everything.integrations.remote_hub.admin import build_service
        from .test_remote_hub_support import A, KEY
        self.config_path = Path(self.hub.store.path).parent / 'private.json'
        self.private = dict(issuer=A.issuer, database=str(self.hub.store.path), public_origin=self.hub.public_origin,
                            route_proof=self.hub.route_proof, ssh_host=self.hub.ssh_host, ssh_host_key=KEY,
                            ssh_keygen=sys.executable, provisioner_socket='synthetic-socket', admin_subjects=[],
                            static_paths=[], automation_producers=[self.config], token_verification='introspection',
                            introspection_client_id='synthetic-client', introspection_client_secret='synthetic-secret')
        self.config_path.write_text(json.dumps(self.private), encoding='utf-8')
        os.chmod(self.config_path, 0o600)
        loaded = build_service(self.config_path)
        self.hub.__dict__.update(loaded.__dict__)
        self.body = dict(producer_id='producer-a', event_id='event-producer', chat_id='chat-a', message_id='message-a',
                         actor_open_id='operator-a', decision=dict(namespace='control-everything.automation.v1',
                         decision_id='decision-a', task_id='task-a', delivery_id='delivery-a', expected_revision=1,
                         progress_revision=2, verdict='approved'))

    def receive(self, body=None, **options):
        return self.request(RECEIVE, self.body if body is None else body, token=self.producer_token, **options)

    def test_open_answers_are_bound_to_the_sent_question_and_producer_route(self):
        from control_everything.integrations.remote_hub.automation_producer import AutomationProducers
        producer = '/remote/producer/automation/outbound/'

        def outbound(operation, **body):
            return self.request(producer + operation, {'producer_id': self.config['producer_id'], **body},
                                token=self.producer_token)

        marker = dict(namespace='control-everything.automation.v1', task_id='task', flow_id='flow',
                      decision_id='review1', requirement_revision=3, reason='plan_clarification')

        def question(step):
            elements = [{'tag': 'markdown', 'content': '保留多久？'},
                        {'tag': 'button', 'value': {**marker, 'decision_id': step}}]
            return {'schema': '2.0', 'project_id': 'project-a', 'body': {'elements': elements}}

        path = '/remote/desktop/automation/card'
        first = self.request(path, question('review1'))[1]
        self.assertEqual(self.request(path, question('review1'))[1]['id'], first['id'])
        second = self.request(path, question('review2'))[1]
        self.assertNotEqual(second['id'], first['id'])
        body = {key: value for key, value in self.body.items() if key != 'decision'}
        body.update(event_id='om_reply', message_id='om_reply',
                    plan_clarification={'parent_message_id': 'om_original', 'text': '按已审方案实现'})
        self.assertEqual(self.receive(body)[0], 409)
        claimed = outbound('claim')[1]
        self.assertEqual(claimed['id'], first['id'])
        self.assertEqual(outbound('sent', id=first['id'], lease_id=claimed['lease_id'], message_id='om_original')[0], 200)
        self.assertEqual(outbound('lookup', message_id='om_original')[1]['card']['body']['elements'][1]['value'], marker)
        received = self.receive(body)
        self.assertEqual(received[0], 200)
        self.assertEqual(self.receive(body)[1]['id'], received[1]['id'])
        clarification = body['plan_clarification']
        self.assertEqual(self.receive({**body, 'plan_clarification': {**clarification, 'text': 'different'}})[0], 409)
        self.assertEqual(self.receive({**body, 'plan_clarification': {**clarification, 'decision_id': 'review2'}})[0], 400)
        self.assertEqual(self.receive({**body, 'chat_id': 'elsewhere'})[0], 403)
        previous = self.request(CLAIM)[1]['message']
        self.assertEqual(previous['id'], self.received['id'])
        self.assertEqual(self.request(ACK, {'message_id': previous['id'], 'lease_id': previous['lease_id']})[0], 200)
        claimed_reply = self.request(CLAIM)[1]['message']['payload']
        self.assertEqual(claimed_reply['kind'], 'feishu_plan_clarification')
        self.assertEqual(claimed_reply['plan_clarification'], {
            **{key: value for key, value in marker.items() if key != 'reason'}, **clarification})
        self.hub.automation_producers = AutomationProducers([{**self.config, 'project_id': 'another-project'}])
        self.assertIsNone(outbound('claim')[1]['card'])
        self.assertIsNone(outbound('lookup', message_id='om_original')[1]['card'])
        self.assertEqual(self.receive(body)[0], 409)

    def test_edits_the_original_acceptance_card_in_order_after_a_lost_receipt(self):
        now = self.hub.store.clock()
        self.hub.store.clock = lambda: now
        desktop = '/remote/desktop/automation/card'
        producer = '/remote/producer/automation/outbound/'
        credentials = {'producer_id': self.config['producer_id']}

        def call(operation, **body):
            return self.request(producer + operation, {**credentials, **body}, token=self.producer_token)

        def mark(claim, message='om_original'):
            return call('sent', id=claim['id'], lease_id=claim['lease_id'], message_id=message)

        def update(inbox, stage, **detail):
            return self.request(desktop, {'acceptance_update': {'inbox_id': inbox, 'stage': stage, **detail}})

        decision = {**self.body['decision'], 'decision_id': 'integrate-current'}
        card = {'schema': '2.0', 'config': {'update_multi': True}, 'body': {'elements': [
            {'tag': 'markdown', 'content': 'Delivery'}, {'tag': 'button', 'value': {**decision, 'flow_id': 'one'}}]}}
        self.assertEqual(self.request(desktop, card)[0], 200)
        _, original, _ = call('claim')
        self.assertNotIn('update_message_id', original)
        click = {**self.body, 'decision': decision, 'message_id': 'om_original'}
        _, receipt, _ = self.receive(click)
        inbox = receipt['id']
        self.assertEqual(update(inbox, 'approved')[0], 409)
        self.assertEqual(mark(original)[0], 200)
        for name, changed in [('message_id', 'om_other'), ('decision', {**decision, 'delivery_id': 'other'})]:
            _, unrelated, _ = self.receive({**click, name: changed, 'event_id': 'changed-' + name})
            self.assertEqual(update(unrelated['id'], 'approved')[1], {'state': 'unavailable'})
        self.assertEqual(update(inbox, 'integrated', commit_sha='a'*40)[0], 409)
        self.assertEqual(update(inbox, 'integrated', commit_sha='invalid')[0], 400)
        status, approval, _ = update(inbox, 'approved')
        self.assertEqual(status, 200)
        self.assertEqual(update(inbox, 'approved')[1], {**approval, 'duplicate': True})
        self.assertEqual(update(inbox, 'integrated', commit_sha='a'*40)[0], 200)
        self.assertEqual(update(inbox, 'integrated', commit_sha='b'*40)[0], 409)

        _, approved, _ = call('claim')
        self.assertEqual(approved['update_message_id'], 'om_original')
        self.assertEqual(approved['card']['header']['title']['content'], '已批准')
        self.assertEqual(call('claim')[1], {'card': None})
        self.assertEqual(mark(approved, 'om_other')[0], 409)
        now += 181
        _, retry, _ = call('claim')
        self.assertEqual(retry['id'], approved['id'])
        self.assertNotEqual(retry['lease_id'], approved['lease_id'])
        self.assertEqual(retry['card'], approved['card'])
        self.assertEqual(mark(approved)[0], 409)
        self.assertEqual(mark(retry)[0], 200)
        _, integrated, _ = call('claim')
        self.assertEqual(integrated['update_message_id'], retry['update_message_id'])
        self.assertEqual(integrated['card']['header']['title']['content'], '已集成 develop')
        self.assertIn('a'*40, integrated['card']['body']['elements'][0]['content'])
        self.assertEqual(mark(integrated)[0], 200)
        self.assertEqual(update(inbox, 'approved')[1]['state'], 'sent')
        self.assertEqual(call('claim')[1], {'card': None})
        self.assertEqual(call('lookup', message_id='om_original')[1]['card'], card)

    def test_waiting_card_is_stored_once_and_claimed_by_its_producer(self):
        value = {'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
                 'requirement_revision': 3, 'choice': '按已审方案实现'}
        card = {'schema': '2.0', 'body': {'elements': [{'tag': 'markdown'}, {'tag': 'button', 'value': value}]}}
        first = self.request('/remote/desktop/automation/card', card)
        self.assertEqual(first[0], 200)
        self.assertFalse(first[1]['duplicate'])
        second = self.request('/remote/desktop/automation/card', card)
        self.assertEqual(second[1], {'id': first[1]['id'], 'duplicate': True, 'state': 'pending'})
        claimed = self.request('/remote/producer/automation/outbound/claim', {'producer_id': 'producer-a'},
                               token=self.producer_token)
        self.assertEqual(claimed[1]['card']['body']['elements'][1]['value']['flow_id'], 'flow-1')
        again = self.request('/remote/producer/automation/outbound/claim', {'producer_id': 'producer-a'},
                             token=self.producer_token)
        self.assertIsNone(again[1]['card'])
        occupied = self.request('/remote/desktop/automation/card', card)
        self.assertEqual(occupied[1], {'id': first[1]['id'], 'duplicate': True, 'state': 'leased'})
        marked = self.request('/remote/producer/automation/outbound/sent',
                              {'producer_id': 'producer-a', 'id': claimed[1]['id'], 'lease_id': claimed[1]['lease_id'],
                               'message_id': 'om-card'},
                              token=self.producer_token)
        self.assertEqual(marked[1]['state'], 'sent')
        replayed = self.request('/remote/producer/automation/outbound/sent',
                                {'producer_id': 'producer-a', 'id': claimed[1]['id'], 'lease_id': claimed[1]['lease_id'],
                                 'message_id': 'om-card'},
                                token=self.producer_token)
        self.assertEqual(replayed[1]['state'], 'sent')
        changed = self.request('/remote/producer/automation/outbound/sent',
                               {'producer_id': 'producer-a', 'id': claimed[1]['id'], 'lease_id': claimed[1]['lease_id'],
                                'message_id': 'om-other'},
                               token=self.producer_token)
        self.assertEqual(changed[0], 409)
        stolen = self.request('/remote/producer/automation/outbound/sent',
                              {'producer_id': 'producer-a', 'id': claimed[1]['id'], 'lease_id': 'not-the-lease',
                               'message_id': 'om-card'},
                              token=self.producer_token)
        self.assertEqual(stolen[0], 409)
        found = self.request('/remote/producer/automation/outbound/lookup',
                             {'producer_id': 'producer-a', 'message_id': 'om-card'}, token=self.producer_token)
        self.assertEqual(found[1]['card']['body']['elements'][1]['value']['flow_id'], 'flow-1')
        self.assertIsNone(self.request('/remote/producer/automation/outbound/lookup',
                                       {'producer_id': 'producer-a', 'message_id': 'om-missing'},
                                       token=self.producer_token)[1]['card'])
        self.assertIsNone(self.request('/remote/producer/automation/outbound/claim', {'producer_id': 'producer-a'},
                                       token=self.producer_token)[1]['card'])
        vague = {'schema': '2.0', 'body': {'elements': [{}, {'value': dict(value, choice='不错')}]}}
        self.assertEqual(self.request('/remote/desktop/automation/card', vague)[0], 400)
        acceptance = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'decision_id': 'accept-delivery', 'task_id': 'task',
            'delivery_id': 'delivery', 'flow_id': 'flow-1', 'expected_revision': 4, 'progress_revision': 5,
            'verdict': 'approved'}}]}}
        stored = self.request('/remote/desktop/automation/card', acceptance)
        self.assertEqual(stored[0], 200)
        self.assertNotEqual(stored[1]['id'], first[1]['id'])
        self.assertTrue(self.request('/remote/desktop/automation/card', acceptance)[1]['duplicate'])
        blocked = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 4, 'reason': 'integration_target_required'}}]}}
        held = self.request('/remote/desktop/automation/card', blocked)
        self.assertEqual(held[0], 200)
        self.assertNotIn(held[1]['id'], (first[1]['id'], stored[1]['id']))
        question = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 5, 'reason': 'human_decision_required'}}]}}
        asked = self.request('/remote/desktop/automation/card', question)
        self.assertEqual(asked[0], 200)
        self.assertNotIn(asked[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id']))
        revision = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 6, 'reason': 'plan_revision_limit'}}]}}
        limited = self.request('/remote/desktop/automation/card', revision)
        self.assertEqual(limited[0], 200)
        self.assertNotIn(limited[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id']))
        changed = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 7, 'reason': 'requirement_changed'}}]}}
        stale = self.request('/remote/desktop/automation/card', changed)
        self.assertEqual(stale[0], 200)
        self.assertNotIn(stale[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id']))
        review = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 8, 'reason': 'independent_review_required'}}]}}
        blocked = self.request('/remote/desktop/automation/card', review)
        self.assertEqual(blocked[0], 200)
        self.assertNotIn(blocked[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id'], stale[1]['id']))
        moved = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 9, 'reason': 'project_directory_changed'}}]}}
        directory = self.request('/remote/desktop/automation/card', moved)
        self.assertEqual(directory[0], 200)
        self.assertNotIn(directory[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id'], stale[1]['id'], blocked[1]['id']))
        archived = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 10, 'reason': 'project_unavailable'}}]}}
        unavailable = self.request('/remote/desktop/automation/card', archived)
        self.assertEqual(unavailable[0], 200)
        self.assertNotIn(unavailable[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id'], stale[1]['id'], blocked[1]['id'], directory[1]['id']))
        drifted = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 11, 'reason': 'verification_evidence_invalid'}}]}}
        evidence = self.request('/remote/desktop/automation/card', drifted)
        self.assertEqual(evidence[0], 200)
        self.assertNotIn(evidence[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id'], stale[1]['id'], blocked[1]['id'], directory[1]['id'], unavailable[1]['id']))
        invalid = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 12, 'reason': 'invalid_code_review'}}]}}
        review = self.request('/remote/desktop/automation/card', invalid)
        self.assertEqual(review[0], 200)
        self.assertNotIn(review[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id'], stale[1]['id'], blocked[1]['id'], directory[1]['id'], unavailable[1]['id'], evidence[1]['id']))
        mismatch = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 13, 'reason': 'model_mismatch'}}]}}
        model = self.request('/remote/desktop/automation/card', mismatch)
        self.assertEqual(model[0], 200)
        self.assertNotIn(model[1]['id'], (first[1]['id'], stored[1]['id'], held[1]['id'], asked[1]['id'], limited[1]['id'], stale[1]['id'], blocked[1]['id'], directory[1]['id'], unavailable[1]['id'], evidence[1]['id'], review[1]['id']))
        missing = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 14, 'reason': 'model_unobserved'}}]}}
        unobserved = self.request('/remote/desktop/automation/card', missing)
        self.assertEqual(unobserved[0], 200)
        self.assertNotIn(unobserved[1]['id'], (model[1]['id'], review[1]['id']))
        unknown = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 15, 'reason': 'verification_unknown'}}]}}
        held_unknown = self.request('/remote/desktop/automation/card', unknown)
        self.assertEqual(held_unknown[0], 200)
        self.assertNotIn(held_unknown[1]['id'], (unobserved[1]['id'], model[1]['id']))
        checker = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 16, 'reason': 'verification_checker_unavailable'}}]}}
        held_checker = self.request('/remote/desktop/automation/card', checker)
        self.assertEqual(held_checker[0], 200)
        self.assertNotIn(held_checker[1]['id'], (held_unknown[1]['id'], unobserved[1]['id']))
        readonly = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 17, 'reason': 'read_only_result_unverified'}}]}}
        held_readonly = self.request('/remote/desktop/automation/card', readonly)
        self.assertEqual(held_readonly[0], 200)
        self.assertNotIn(held_readonly[1]['id'], (held_checker[1]['id'], held_unknown[1]['id']))
        callback = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 18, 'reason': 'verification_callback_unavailable'}}]}}
        held_callback = self.request('/remote/desktop/automation/card', callback)
        self.assertEqual(held_callback[0], 200)
        self.assertNotIn(held_callback[1]['id'], (held_readonly[1]['id'], held_checker[1]['id']))
        unpublished = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 19, 'reason': 'automation_delivery_unverified'}}]}}
        held_unpublished = self.request('/remote/desktop/automation/card', unpublished)
        self.assertEqual(held_unpublished[0], 200)
        self.assertNotIn(held_unpublished[1]['id'], (held_callback[1]['id'], held_readonly[1]['id']))
        busy = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 20, 'reason': 'automation_project_busy'}}]}}
        held_busy = self.request('/remote/desktop/automation/card', busy)
        self.assertEqual(held_busy[0], 200)
        self.assertNotIn(held_busy[1]['id'], (held_unpublished[1]['id'], held_callback[1]['id']))
        planning = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 21, 'reason': 'invalid_planning_result'}}]}}
        held_planning = self.request('/remote/desktop/automation/card', planning)
        self.assertEqual(held_planning[0], 200)
        self.assertNotIn(held_planning[1]['id'], (held_busy[1]['id'], held_unpublished[1]['id']))
        changed = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 22, 'reason': 'automation_plan_changed'}}]}}
        held_changed = self.request('/remote/desktop/automation/card', changed)
        self.assertEqual(held_changed[0], 200)
        self.assertNotIn(held_changed[1]['id'], (held_planning[1]['id'], held_busy[1]['id']))
        refused = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 23, 'reason': 'read_only_launch_args_unsupported'}}]}}
        held_refused = self.request('/remote/desktop/automation/card', refused)
        self.assertEqual(held_refused[0], 200)
        self.assertNotIn(held_refused[1]['id'], (held_changed[1]['id'], held_planning[1]['id']))
        override = {'schema': '2.0', 'body': {'elements': [{}, {'value': {
            'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-1',
            'requirement_revision': 24, 'reason': 'read_only_command_override_unsupported'}}]}}
        held_override = self.request('/remote/desktop/automation/card', override)
        self.assertEqual(held_override[0], 200)
        self.assertNotIn(held_override[1]['id'], (held_refused[1]['id'], held_changed[1]['id']))

    def test_config_exposes_only_current_device_public_contexts(self):
        from control_everything.integrations.remote_hub.automation_producer import AutomationProducers
        configs = [self.config, dict(self.config, producer_id='other', device_id='other-device',
                   token_sha256='1' * 64), dict(self.config, producer_id='old', generation=99,
                   token_sha256='2' * 64)]
        self.hub.automation_producers = AutomationProducers(configs)
        status, body, *_ = self.request('/remote/desktop/config', method='GET')
        self.assertEqual(status, 200)
        contexts = body['automation_identity_contexts']
        self.assertEqual(contexts, [{key: value for key, value in self.config.items()
                                   if key != 'token_sha256'}])
        self.assertNotIn(self.producer_token, json.dumps(contexts))
        self.assertNotIn('token', json.dumps(contexts))

    def test_binding_transport_is_strict_and_persistent(self):
        body = {key: value for key, value in self.body.items() if key != 'decision'}
        body['binding'] = dict(namespace='control-everything.identity.v1', challenge_id='challenge', nonce='nonce')
        self.assertEqual(self.receive(body)[0], 200)
        with self.hub.store.transaction() as db:
            db.execute('DELETE FROM automation_inbox WHERE id=?', (self.received['id'],))
        payload = self.request(CLAIM)[1]['message']['payload']
        self.assertEqual(payload, dict(kind='feishu_identity_binding', producer_id='producer-a',
            project_id='project-a', channel_account_id='channel-a', app_id='app-a', chat_id='chat-a',
            message_id=body['message_id'], actor_open_id=body['actor_open_id'], binding=body['binding']))
        changed = dict(body, binding=dict(body['binding'], nonce='different'))
        self.assertEqual(self.receive(changed)[0], 409)
        for extra in ('app_id', 'project_id', 'actor_role'):
            self.assertEqual(self.receive(dict(body, **{extra: 'forged'}))[0], 400)
        self.assertEqual(self.receive(dict(body, decision=self.body['decision']))[0], 400)
        for extra in ('actor_open_id', 'app_id', 'role'):
            self.assertEqual(self.receive(dict(body, binding=dict(body['binding'], **{extra: 'forged'})))[0], 400)
        for change in ({'namespace': 'wrong'}, {'nonce': ''}, {'challenge_id': 1}):
            self.assertEqual(self.receive(dict(body, binding=dict(body['binding'], **change)))[0], 400)

    def test_producer_replay_and_context(self):
        first = self.receive()
        self.assertEqual(first[0], 200)
        self.assertEqual(self.receive()[:2], first[:2])
        with self.hub.store.transaction() as db:
            db.execute('DELETE FROM automation_inbox WHERE id=?', (self.received['id'],))
        message = self.request(CLAIM)[1]['message']
        self.assertEqual(message['payload']['actor_open_id'], 'operator-a')
        self.assertEqual(message['payload']['project_id'], 'project-a')
        self.assertEqual(message['payload']['decision'], self.body['decision'])
        self.assertEqual(self.request(ACK, dict(message_id=message['id'], lease_id=message['lease_id']))[0], 200)
        self.assertEqual(self.receive()[1]['state'], 'acknowledged')

    def test_new_assignment_and_dynamic_choice_are_delivered_as_typed_events(self):
        context = {key: value for key, value in self.body.items() if key != 'decision'}
        context.update(event_id='om-new', message_id='om-new')
        assignment = {'namespace': 'control-everything.automation.v1', 'text': '新增任务筛选'}
        self.assertEqual(self.receive({**context, 'event_id': 'mismatch', 'new_task': assignment})[0], 400)
        self.assertEqual(self.receive({**context, 'new_task': {**assignment, 'cwd': 'outside'}})[0], 400)
        first = self.receive({**context, 'new_task': assignment})
        self.assertEqual(first[0], 200)
        self.assertEqual(self.receive({**context, 'new_task': assignment})[1], first[1])
        with self.hub.store.transaction() as db:
            db.execute('DELETE FROM automation_inbox WHERE id=?', (self.received['id'],))
        item = self.request(CLAIM)[1]['message']
        self.assertEqual(item['payload']['kind'], 'feishu_new_task')
        self.assertEqual(item['payload']['project_id'], 'project-a')
        self.assertEqual(item['payload']['assignment'], assignment)
        self.assertEqual(self.request(ACK, dict(message_id=item['id'], lease_id=item['lease_id']))[0], 200)

        choice = {'namespace': assignment['namespace'], 'task_id': 'task-a', 'flow_id': 'flow-a',
                  'decision_id': 'decision-a', 'choice_id': 'minimal', 'requirement_revision': 1}
        card = {'schema': '2.0', 'project_id': 'project-a', 'body': {'elements': [
            {'tag': 'div'}, {'tag': 'div'}, {'tag': 'button', 'value': choice}]}}
        self.assertEqual(self.request('/remote/desktop/automation/card', dict(card, project_id='other'))[0], 409)
        self.assertEqual(self.request('/remote/desktop/automation/card', card)[0], 200)
        outbound = self.request('/remote/producer/automation/outbound/claim',
                                {'producer_id': 'producer-a'}, token=self.producer_token)
        self.assertNotIn('project_id', outbound[1]['card'])
        self.assertEqual(outbound[1]['card']['body']['elements'][2]['value'], choice)
        self.assertEqual(self.receive({**context, 'event_id': 'click-1', 'plan_choice': choice})[0], 200)
        payload = self.request(CLAIM)[1]['message']['payload']
        self.assertEqual(payload['kind'], 'feishu_plan_choice')
        self.assertEqual(payload['plan_choice'], choice)

    def test_producer_boundaries(self):
        self.assertEqual(self.request(RECEIVE, self.body)[0], 401)
        self.assertEqual(self.receive(dict(self.body, chat_id='other'))[0], 403)
        for field in ('source', 'project_id', 'actor_role', 'device_id'):
            self.assertEqual(self.receive(dict(self.body, **{field:'forged'}))[0], 400)
        self.assertEqual(self.receive(dict(self.body, decision=dict(self.body['decision'], actor_role='owner')))[0], 400)
        self.assertEqual(self.receive(method='GET')[0], 405)
        self.assertEqual(self.request(RECEIVE+'?', self.body, token=self.producer_token)[0], 400)
        self.assertEqual(self.request(CLAIM, token=self.producer_token)[0], 401)

    def test_producer_storage_failure(self):
        with self.hub.store.transaction() as db:
            db.execute("CREATE TRIGGER reject_receive BEFORE INSERT ON automation_inbox BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
        self.assertEqual(self.receive()[0], 503)

    def test_rebuild_rotation_conflict_and_closed_config(self):
        from control_everything.integrations.remote_hub.admin import build_service
        first = self.receive()
        self.hub.__dict__.update(build_service(self.config_path).__dict__)
        self.assertEqual(self.receive()[:2], first[:2])
        changed = copy.deepcopy(self.body)
        changed['decision']['verdict'] = 'rejected'
        self.assertEqual(self.receive(changed)[0], 409)
        self.private['automation_producers'][0]['producer_id'] = 'rotated'
        self.private['automation_producers'][0]['token_sha256'] = hashlib.sha256(('b'*50).encode()).hexdigest()
        self.config_path.write_text(json.dumps(self.private), encoding='utf-8')
        self.hub.__dict__.update(build_service(self.config_path).__dict__)
        self.assertEqual(self.request(RECEIVE, dict(self.body, producer_id='rotated'), token='b'*50)[:2], first[:2])
        self.private['automation_producers'][0]['project_id'] = 'changed-route'
        self.config_path.write_text(json.dumps(self.private), encoding='utf-8')
        self.hub.__dict__.update(build_service(self.config_path).__dict__)
        self.assertEqual(self.request(RECEIVE, dict(self.body, producer_id='rotated'), token='b'*50)[0], 409)
        del self.private['automation_producers']
        self.config_path.write_text(json.dumps(self.private), encoding='utf-8')
        self.hub.__dict__.update(build_service(self.config_path).__dict__)
        self.assertEqual(self.receive()[0], 401)

    def test_revoked_target(self):
        self.hub.store.mark_revoking(self.device['device_id'])
        self.assertEqual(self.receive()[0], 409)

    def test_invalid_config_is_rejected(self):
        from control_everything.integrations.remote_hub.automation_producer import AutomationProducers
        for change in ({'generation': True}, {'token_sha256': 'BAD'}, {'actor_role': 'owner'}):
            with self.assertRaises(ValueError):
                AutomationProducers([dict(self.config, **change)])
        with self.assertRaises(ValueError):
            AutomationProducers([self.config, self.config])

    def test_generation_and_membership_are_checked_by_mailbox(self):
        from .test_remote_hub_support import A
        with self.hub.store.transaction() as db:
            db.execute('UPDATE devices SET generation=generation+1 WHERE device_id=?', (self.device['device_id'],))
        self.assertEqual(self.receive()[0], 409)
        with self.hub.store.transaction() as db:
            db.execute('UPDATE devices SET generation=generation-1 WHERE device_id=?', (self.device['device_id'],))
        self.hub.store.set_member(A, 'disabled')
        self.assertEqual(self.receive()[0], 403)

    def test_invalid_identity_and_body_do_not_persist(self):
        for token in ('wrong', 'synthetic-client', self.token):
            self.assertEqual(self.request(RECEIVE, self.body, token=token)[0], 401)
        for headers in ({'Authorization': ''}, {'Authorization':'', 'Cookie':'forged',
                         'X-Auth-Request-User':'account-a', 'X-CE-Route-Proof':self.hub.route_proof}):
            self.assertEqual(self.receive(headers=headers)[0], 401)
        self.assertEqual(self.receive(dict(self.body, producer_id='unknown'))[0], 401)
        for key, value in (('expected_revision', True), ('progress_revision', -1), ('verdict', 'execute'),
                           ('namespace', 'other'), ('decision_id', '')):
            body = copy.deepcopy(self.body)
            body['decision'][key] = value
            self.assertEqual(self.receive(body)[0], 400)
        for method in ('PUT', 'PATCH', 'DELETE', 'OPTIONS'):
            self.assertEqual(self.receive(method=method)[0], 405)
        self.assertEqual(self.receive(headers={'Content-Type':'text/plain'})[0], 415)
        with self.hub.store.transaction() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM automation_inbox').fetchone()[0], 1)

    def test_duplicate_security_headers_and_limit(self):
        import http.client
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            connection.putrequest('POST', RECEIVE)
            connection.putheader('Authorization', 'Bearer ' + self.producer_token)
            connection.putheader('Authorization', 'Bearer ' + self.producer_token)
            connection.putheader('Content-Type', 'application/json')
            connection.putheader('Content-Length', '0')
            connection.endheaders()
            response = connection.getresponse()
            self.assertEqual(response.status, 400)
            response.read()
        finally:
            connection.close()
        self.assertEqual(self.receive(dict(self.body, actor_open_id='a'*17000))[0], 413)

    def test_unsupported_verbs_keep_existing_surface_and_head_has_no_body(self):
        import http.client
        import inspect
        from http.server import BaseHTTPRequestHandler
        self.assertIn('NOT_IMPLEMENTED', inspect.getsource(BaseHTTPRequestHandler.handle_one_request))
        self.assertFalse(hasattr(BaseHTTPRequestHandler, 'do_PUT'))
        for method, path, expected in (('PUT', RECEIVE, 405), ('HEAD', RECEIVE, 405),
                                       ('PUT', CLAIM, 501), ('HEAD', CLAIM, 501)):
            connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
            try:
                connection.request(method, path, headers={'Authorization':'Bearer '+self.producer_token})
                response = connection.getresponse()
                self.assertEqual(response.status, expected)
                content = response.read()
                if method == 'HEAD':
                    self.assertEqual(content, b'')
            finally:
                connection.close()

    def stage_card(self, step, wait):
        value = {'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow',
                 'requirement_revision': 4, 'step_id': step, 'wait_revision': wait}
        return {'schema': '2.0', 'project_id': 'project-a', 'body': {'elements': [
            {'tag': 'markdown', 'content': '等待'},
            {'tag': 'button', 'value': {**value, 'action': 'retry'}},
            {'tag': 'button', 'value': {**value, 'action': 'cancel'}}]}}

    def claim_card(self):
        status, claim, _ = self.request('/remote/producer/automation/outbound/claim',
                                        {'producer_id': 'producer-a'}, token=self.producer_token)
        self.assertEqual(status, 200)
        return claim

    def test_each_timeout_gets_one_card_for_its_wait_across_steps_and_retries(self):
        desktop = '/remote/desktop/automation/card'
        sent = set()
        for step, wait in [('plan', 3), ('review', 8), ('review', 10)]:
            card = self.stage_card(step, wait)
            status, first, _ = self.request(desktop, card)
            self.assertEqual(status, 200)
            self.assertNotIn(first['id'], sent)
            claim = self.claim_card()
            self.assertEqual(claim['id'], first['id'])
            self.assertEqual(claim['card']['body'], card['body'])
            self.assertEqual(self.request('/remote/producer/automation/outbound/sent', {
                'producer_id': 'producer-a', 'id': first['id'], 'lease_id': claim['lease_id'],
                'message_id': 'om_' + str(wait)}, token=self.producer_token)[0], 200)
            self.assertEqual(self.request(desktop, card)[1], {'duplicate': True, 'id': first['id'], 'state': 'sent'})
            sent.add(first['id'])
        self.assertIsNone(self.claim_card()['card'])

    def test_stage_callback_carries_the_card_wait_revision_to_the_device(self):
        envelope = dict(self.body)
        del envelope['decision']
        action = self.stage_card('review', 10)['body']['elements'][1]['value']
        legacy = {key: value for key, value in action.items() if key != 'wait_revision'}
        self.assertEqual(self.receive({**envelope, 'stage_action': legacy})[0], 400)
        self.assertEqual(self.receive({**envelope, 'stage_action': {**action, 'wait_revision': True}})[0], 400)
        status, receipt, _ = self.receive({**envelope, 'stage_action': action})
        self.assertEqual(status, 200)
        messages = self.request(CLAIM, {'limit': 2})[1]['messages']
        message, = [item for item in messages if item['id'] == receipt['id']]
        self.assertEqual(message['payload']['stage_action'], action)

    def test_long_outage_parks_unknown_send_and_leaves_unattempted_cards_deliverable(self):
        desktop = '/remote/desktop/automation/card'
        now = [1000]
        self.hub.store.clock = lambda: now[0]
        value = {'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'first',
                 'requirement_revision': 3, 'reason': 'human_decision_required'}
        card = {'schema': '2.0', 'body': {'elements': [{'tag': 'markdown', 'content': '等待'},
                                                       {'tag': 'button', 'value': value}]}}
        stored = self.request(desktop, card)[1]['id']
        initial = self.claim_card()
        now[0] += 1800
        retry = self.claim_card()
        self.assertEqual(initial['id'], retry['id'])
        other = copy.deepcopy(card)
        other['body']['elements'][1]['value']['flow_id'] = 'later'
        other_id = self.request(desktop, other)[1]['id']
        now[0] += 1800
        with self.assertLogs('control_everything.integrations.remote_hub.service', level='ERROR') as logs:
            self.assertEqual(self.claim_card()['id'], other_id)
        self.assertIn('send_outcome_unknown', ' '.join(logs.output))
        now[0] += 7200
        self.assertEqual(self.request(desktop, card)[1], {'duplicate': True, 'id': stored, 'state': 'send_outcome_unknown'})
        # A delayed positive receipt from the last lease resolves the uncertainty without sending again.
        self.assertEqual(self.request('/remote/producer/automation/outbound/sent', {
            'producer_id': 'producer-a', 'id': stored, 'lease_id': retry['lease_id'],
            'message_id': 'om_confirmed'}, token=self.producer_token)[0], 200)
        self.assertEqual(self.request(desktop, card)[1]['state'], 'sent')

    def test_v8_migration_parks_previously_claimed_card_but_sends_old_unclaimed_card(self):
        from control_everything.integrations.remote_hub.store import CARD_ATTEMPT_BACKUP_SUFFIX, RemoteHubStore
        with self.hub.store.transaction() as db:
            db.execute('ALTER TABLE automation_outbound_cards DROP COLUMN first_attempt_at')
            db.execute('UPDATE schema_version SET version=8')
            db.executemany('''INSERT INTO automation_outbound_cards
                (id,device_id,producer_id,flow_id,requirement_revision,card_json,created_at,lease_id,leased_at,send_attempts)
                VALUES(?,?,'producer-a',?,1,'{}',?,?,?,?)''', [
                ('old-claimed', self.device['device_id'], 'flow-1', 1000, 'old-lease', 7900, 2),
                ('old-pending', self.device['device_id'], 'flow-2', 1010, None, None, 0)])
        path = self.hub.store.path
        self.hub.store = RemoteHubStore(path, clock=lambda: 8200)
        self.assertTrue(Path(path + CARD_ATTEMPT_BACKUP_SUFFIX).is_file())
        with self.assertLogs('control_everything.integrations.remote_hub.service', level='ERROR'):
            self.assertEqual(self.claim_card()['id'], 'old-pending')
        with self.hub.store.transaction() as db:
            rows = db.execute('SELECT id,first_attempt_at,last_failure FROM automation_outbound_cards ORDER BY id')
            self.assertEqual([tuple(row) for row in rows], [('old-claimed', 1000, 'send_outcome_unknown'),
                                                           ('old-pending', 8200, None)])

    def test_exhausted_card_stops_resending_but_accepts_last_lease_receipt(self):
        from control_everything.integrations.remote_hub.service import _CARD_LEASE_SECONDS, _CARD_SEND_ATTEMPTS
        value = {'namespace': 'control-everything.automation.v1', 'task_id': 'task', 'flow_id': 'flow-retry',
                 'requirement_revision': 3, 'reason': 'human_decision_required'}
        card = {'schema': '2.0', 'body': {'elements': [{'tag': 'markdown', 'content': '等待'},
                                                       {'tag': 'button', 'value': value}]}}
        stored = self.request('/remote/desktop/automation/card', card)
        self.assertEqual(stored[0], 200)
        now = [self.hub.store.clock()]
        self.hub.store.clock = lambda: now[0]
        claim = '/remote/producer/automation/outbound/claim'
        leases = []
        for _ in range(_CARD_SEND_ATTEMPTS):
            status, body, _ = self.request(claim, {'producer_id': 'producer-a'}, token=self.producer_token)
            self.assertEqual(status, 200)
            self.assertEqual(body['id'], stored[1]['id'])
            leases.append(body['lease_id'])
            now[0] += _CARD_LEASE_SECONDS + 5
        with self.assertLogs('control_everything.integrations.remote_hub.service', level='ERROR') as logs:
            exhausted = self.request(claim, {'producer_id': 'producer-a'}, token=self.producer_token)
        self.assertIsNone(exhausted[1]['card'])
        self.assertEqual(len(set(leases)), _CARD_SEND_ATTEMPTS)
        self.assertTrue(any('automation_waiting_card_abandoned' in line for line in logs.output))
        replay = self.request('/remote/desktop/automation/card', card)
        self.assertEqual(replay[1]['state'], 'abandoned')
        self.assertNotIn(card['body']['elements'][0]['content'], '\n'.join(logs.output))
        self.assertIsNone(self.claim_card()['card'])

        def mark(lease, message):
            return self.request('/remote/producer/automation/outbound/sent', {
                'producer_id': 'producer-a', 'id': stored[1]['id'], 'lease_id': lease,
                'message_id': message}, token=self.producer_token)

        self.assertEqual(mark(leases[-2], 'om_stale')[0], 409)
        expected = (200, {'id': stored[1]['id'], 'state': 'sent'})
        self.assertEqual(mark(leases[-1], 'om_last')[:2], expected)
        self.assertEqual(mark(leases[-1], 'om_last')[:2], expected)
        self.assertEqual(mark(leases[-1], 'om_conflict')[0], 409)
        self.assertEqual(self.request('/remote/desktop/automation/card', card)[1]['state'], 'sent')
        self.assertIsNone(self.claim_card()['card'])
