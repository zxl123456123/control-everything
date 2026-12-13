"""Synthetic peers and temporary private directories; no remote or personal state."""
import base64
from copy import deepcopy
import json
import shutil
import subprocess
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from control_everything.integrations.remote_connector import (
    ConnectorConfig, RemotePeer, ConnectorError, ConnectorStore, DPAPI, RemoteConnector, DeviceKeys, InitialServerConfig,
)

from control_everything.integrations.oidc_discovery import OidcDiscovery
from control_everything.integrations.remote_account import RemoteAccount
TOKEN = "A" * 43
CONFIG = {"device_id": "device-1", "generation": 1, "credential_revision": 1,
          "public_origin": "https://workbench.example.test", "proxy_token": TOKEN,
          "ssh": {"host": "relay.example.test", "port": 2223, "user": "ce_device1",
                  "host_key": "ssh-ed25519 " + "A" * 68}, "remote_http_port": 19001, "remote_ws_port": 19002}
IDENTITY = {"installation_id": "installation-1", "public_key": "ssh-ed25519 " + "A" * 68,
            "key_fingerprint": "SHA256:fixture"}


class Protector:
    def protect(self, raw): return b"PROTECTED:" + raw
    def unprotect(self, raw):
        if not raw.startswith(b"PROTECTED:"): raise ValueError()
        return raw[10:]


class ClockStop:
    def __init__(self, clock): self.clock, self.stopped, self.waits = clock, False, []
    def wait(self, delay):
        self.waits.append(delay)
        self.clock[0] += delay
        return self.stopped
    def set(self): self.stopped = True
    def clear(self): self.stopped = False
    def is_set(self): return self.stopped


class Peer:
    def __init__(self):
        self.calls, self.tokens = [], []
        self.config = deepcopy(CONFIG)
        self.match = None
        self.complete_error = None
        self.config_error = None
        self.complete_revision = 1
        self.identity = {"account": {"sub": "subject-A", "issuer": "https://identity.example.test/realms/team", "name": "Member A"}, "member_active": True}
        self.identity_error = None
        self.revoke_error = None
        self.verification_uri = "https://identity.example.test/realms/team/device"
        self.verification_uri_complete = None

    def request(self, method, path, body=None, token=None, *, oauth=False):
        self.calls.append((method, path, body, token))
        if path == "/auth/device":
            grant = {"device_code": "secret-code", "user_code": "USER-CODE", "verification_uri": self.verification_uri, "expires_in": 30, "interval": 1}
            if self.verification_uri_complete is not None:
                grant["verification_uri_complete"] = self.verification_uri_complete
            return grant
        if path == "/token":
            if self.tokens:
                value = self.tokens.pop(0)
                if isinstance(value, Exception): raise value
                return value
            return {"access_token": "fixture-oauth", "refresh_token": "discard-this", "expires_in": 3600}
        if path.endswith('/identity'):
            if self.identity_error: raise self.identity_error
            return deepcopy(self.identity)
        if path.endswith('/status'):
            if self.match is None: raise ConnectorError("not_found", 404)
            return deepcopy(self.match)
        if path.endswith('/complete'):
            if self.complete_error: raise self.complete_error
            self.config['credential_revision'] = self.complete_revision
            return {"device_id": "device-1", "generation": 1, "credential_revision": self.complete_revision, "control_token": TOKEN, "config": self.config}
        if path.endswith('/enrollment') or path.endswith('/recover'):
            return {"challenge_id": "challenge-1", "payload": base64.b64encode(b'canonical stored server bytes').decode(), "expires_at": 9999}
        if path.endswith('/config'):
            if self.config_error: raise self.config_error
            return deepcopy(self.config)
        if path.endswith('/heartbeat'): return {"state": "online"}
        if path.endswith('/revoke'):
            if self.revoke_error: raise self.revoke_error
            return {"state": "revoked"}
        raise AssertionError(path)


class ConnectorConfigTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.tool = Path(self.temp.name).resolve() / 'synthetic-tool.exe'
        self.tool.write_bytes(b'not executable; configuration validation only')

    def config(self, issuer, **overrides):
        values = dict(issuer=issuer, hub_origin='https://workbench.example.test',
                      ssh_executable=self.tool, keygen_executable=self.tool)
        values.update(overrides)
        return ConnectorConfig(**values)

    def test_initial_server_config_is_one_time_and_protected(self):
        root = Path(self.temp.name).resolve() / 'remote'
        api = SimpleNamespace(owner=lambda _: object(), close=lambda _: None)
        factory = lambda p: ConnectorStore(p, protector=Protector(), secure_directory=lambda _: None, api=api)
        setup = InitialServerConfig(root, self.tool, self.tool, store_factory=factory)
        self.assertIsNone(setup.load())
        setup.configure('https://identity.example.test/realms/team', 'https://workbench.example.test')
        first = setup.load()
        stale = InitialServerConfig(root, self.tool, self.tool, store_factory=factory)
        stale.load()
        self.assertEqual(first['issuer'], 'https://identity.example.test/realms/team')
        self.assertEqual(first['hub_origin'], 'https://workbench.example.test')
        self.assertRegex(first['storage'], r'^generation-[0-9a-f]{32}$')
        self.assertTrue((root / 'server-config.bin').read_bytes().startswith(b'PROTECTED:'))
        old_store = factory(root / first['storage'])
        setup.configure('https://other.example.test/realm', 'https://other.example.test')
        second = setup.load()
        self.assertNotEqual(first['storage'], second['storage'])
        with self.assertRaises(ConnectorError):
            stale.configure('https://stale.example.test/realm', 'https://stale.example.test')
        old_store.write('credentials.bin', {'control_token': 'late-old-token'}, protected=True)
        self.assertIsNone(factory(root / second['storage']).read('credentials.bin', protected=True))
        self.assertEqual(old_store.read('credentials.bin', protected=True)['control_token'], 'late-old-token')
        factory(root / second['storage']).write('pending.json', {'operation': 'bind'})
        with self.assertRaises(ConnectorError):
            setup.configure('https://third.example.test/realm', 'https://third.example.test')
        self.assertEqual(setup.load(), second)

    def test_reconfiguration_rejects_saved_credentials_and_recovery(self):
        for name in ('credentials.bin', 'account-oauth.json', 'pending.json', 'revocation.json', 'revocation_requested.json'):
            root = Path(self.temp.name) / ('reconfigure-' + name.replace('.', '-'))
            factory = lambda p: ConnectorStore(p, protector=Protector(), secure_directory=lambda _: None,
                                                api=SimpleNamespace(owner=lambda _: object(), close=lambda _: None))
            setup = InitialServerConfig(root, self.tool, self.tool, store_factory=factory)
            setup.configure('https://identity.example.test/realm', 'https://workbench.example.test')
            first = setup.load()
            state = factory(root / first['storage'])
            state.write(name, {'fixture': True}, protected=name.endswith('.bin') or name == 'account-oauth.json')
            with self.subTest(name=name), self.assertRaises(ConnectorError):
                setup.configure('https://other.example.test/realm', 'https://other.example.test')
            self.assertEqual(setup.load(), first)

    def test_initial_server_config_rejects_existing_state_and_invalid_urls(self):
        for name in ('credentials.bin', 'account-oauth.json', 'pending.json', 'revocation.json', 'installation.json'):
            root = Path(self.temp.name).resolve() / name.replace('.', '-')
            root.mkdir()
            (root / name).write_bytes(b'fixture')
            factory = lambda p: ConnectorStore(p, protector=Protector(), secure_directory=lambda _: None,
                                                api=SimpleNamespace(owner=lambda _: object(), close=lambda _: None))
            setup = InitialServerConfig(root, self.tool, self.tool, store_factory=factory)
            with self.subTest(name=name), self.assertRaises(ConnectorError):
                setup.configure('https://identity.example.test/realm', 'https://workbench.example.test')
            self.assertFalse((root / 'server-config.bin').exists())
        with self.assertRaises(ValueError):
            InitialServerConfig(Path(self.temp.name) / 'new', self.tool, self.tool).configure('https://user:secret@identity.example.test', 'https://workbench.example.test')

    def test_embedded_endpoints_pin_legacy_profile_without_changing_credentials(self):
        root = Path(self.temp.name).resolve() / 'legacy'
        root.mkdir()
        (root / 'credentials.bin').write_bytes(b'legacy-protected-credential')
        factory = lambda p: ConnectorStore(p, protector=Protector(), secure_directory=lambda _: None,
                                            api=SimpleNamespace(owner=lambda _: object(), close=lambda _: None))
        setup = InitialServerConfig(root, self.tool, self.tool, store_factory=factory)
        embedded = {'issuer': 'https://identity.example.test/realm', 'hub_origin': 'https://workbench.example.test'}
        saved = {**embedded, 'storage': 'legacy'}
        self.assertEqual(setup.load(embedded), saved)
        self.assertEqual(setup.load(), saved)
        self.assertEqual((root / 'credentials.bin').read_bytes(), b'legacy-protected-credential')
        with self.assertRaises(ConnectorError):
            setup.load({**embedded, 'hub_origin': 'https://other.example.test'})
        with self.assertRaises(ConnectorError):
            setup.configure(embedded['issuer'], embedded['hub_origin'])
        self.assertEqual(setup.load(), saved)

    def test_any_https_issuer_path_is_preserved(self):
        for path in ('', '/realms/team', '/identity/realms/control-everything', '/auth/realms/team', '/application/o/workbench',
                     '/oauth2/default', '/tenant.v2/oidc~x'):
            issuer = 'https://identity.example.test' + path
            with self.subTest(path=path):
                self.assertEqual(self.config(issuer).issuer, issuer)

    def test_issuer_rejects_trailing_slash_encoding_traversal_and_url_components(self):
        paths = ('/identity//realms/team', '/identity/realms/', '/identity/realms/team/',
                 '/identity/../realms/team', '/identity/realms/.', '/identity/realms/..', '/realms/.', '/realms/..',
                 '/%69dentity/realms/team', '/identity/realms/%2e%2e',
                 '/identity/realms/team%2Fextra', '/identity/realms/team?x=1',
                 '/identity/realms/team#fragment', '/', '/realms/te am', '/realms/te\\am')
        for path in paths:
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.config('https://identity.example.test' + path)
        for issuer in ('http://identity.example.test/identity/realms/team',
                       'https://user@identity.example.test/identity/realms/team',
                       'https://identity.example.test:443/identity/realms/team',
                       'https://identity.example.test:0/identity/realms/team',
                       'https://identity.example.test%2fother/identity/realms/team'):
            with self.subTest(issuer=issuer), self.assertRaises(ValueError):
                self.config(issuer)

    def test_prefixed_issuer_retains_client_hub_and_tool_checks(self):
        issuer = 'https://identity.example.test/identity/realms/team'
        for overrides, code in (({'client_id': 'other-client'}, 'remote_client_invalid'),
                                ({'hub_origin': 'http://workbench.example.test'}, 'remote_origin_invalid'),
                                ({'ssh_executable': self.tool.parent / 'missing.exe'}, 'remote_tool_missing'),
                                ({'keygen_executable': self.tool.parent / 'missing.exe'}, 'remote_tool_missing')):
            with self.subTest(fields=tuple(overrides)), self.assertRaisesRegex(ValueError, code):
                self.config(issuer, **overrides)


class DiscoveredEndpointTests(unittest.TestCase):
    """The device flow talks to the endpoints the issuer advertises, never to hardcoded provider paths."""

    def peer(self, document):
        issuer = 'https://identity.example.test/application/o/workbench'
        peer = RemotePeer(SimpleNamespace(issuer=issuer, hub_origin='https://workbench.example.test'))
        peer.discovery = OidcDiscovery(issuer, fetch=lambda url: dict(document, issuer=issuer))
        seen = []

        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, limit): return b'{"ok": true}'

        class Opener:
            def open(self, request, timeout):
                seen.append((request.full_url, request.data))
                return Response()
        peer.opener = Opener()
        return peer, seen

    def test_device_and_token_requests_use_advertised_endpoints(self):
        peer, seen = self.peer({'device_authorization_endpoint': 'https://identity.example.test/application/o/device/',
                                'token_endpoint': 'https://identity.example.test/application/o/token/'})
        peer.request('POST', '/auth/device', {'client_id': 'workbench-desktop'}, oauth=True)
        peer.request('POST', '/token', {'client_id': 'workbench-desktop'}, oauth=True)
        self.assertEqual([url for url, _ in seen], ['https://identity.example.test/application/o/device/',
                                                    'https://identity.example.test/application/o/token/'])

    def test_missing_foreign_or_unsafe_endpoints_fail_as_an_unreachable_identity_service(self):
        for document in ({}, {'token_endpoint': 'https://other.example.test/token'}, {'token_endpoint': 'http://identity.example.test/token'}):
            peer, seen = self.peer(document)
            with self.subTest(document=document), self.assertRaises(ConnectorError) as caught:
                peer.request('POST', '/token', {'client_id': 'workbench-desktop'}, oauth=True)
            self.assertEqual(caught.exception.code, 'remote_network_unavailable')
            self.assertEqual(seen, [])

    def test_only_the_two_device_flow_paths_are_reachable(self):
        peer, seen = self.peer({})
        with self.assertRaises(ConnectorError):
            peer.request('POST', '/revoke', {}, oauth=True)
        self.assertEqual(seen, [])


class ConnectorTests(unittest.TestCase):
    def test_current_binding_does_not_wait_for_connector_or_store_locks(self):
        self.authorize(); self.connector.confirm()
        finished = threading.Event()
        results = []
        def read():
            results.append(self.connector.current_binding())
            finished.set()
        with self.connector._lock, self.store.locked():
            worker = threading.Thread(target=read)
            worker.start()
            timely = finished.wait(1)
        worker.join(2)
        self.assertTrue(timely, 'binding read waited for a lock held across mailbox writes')
        self.assertEqual(results[0]['device_id'], 'device-1')

    def test_current_binding_rejects_mid_read_credential_and_revocation_changes(self):
        self.authorize(); self.connector.confirm()
        original = self.store.read
        for revoke in (False, True):
            count = [0]
            def changing(name, **kwargs):
                value = original(name, **kwargs)
                if name == 'credentials.bin':
                    count[0] += 1
                    if count[0] == 1:
                        if revoke:
                            self.store.write('revocation_requested.json', {'requested': True})
                        else:
                            self.store.write(name, dict(value, credential_revision=2), protected=True)
                return value
            self.store.read = changing
            try:
                self.assertIsNone(self.connector.current_binding())
            finally:
                self.store.read = original
                self.store.clear('revocation_requested.json')

    def test_identity_context_request_rejects_changed_credential(self):
        self.authorize(); self.connector.confirm()
        original = self.peer.request
        def changed(*args, **kwargs):
            result = original(*args, **kwargs)
            credential = self.store.read('credentials.bin', protected=True)
            self.store.write('credentials.bin', dict(credential, control_token='B' * 43), protected=True)
            return result
        self.peer.request = changed
        with self.assertRaises(ConnectorError): self.connector.list_identity_contexts()
        self.tunnel.close.assert_not_called()

    def test_identity_context_change_and_invalid_fields(self):
        self.authorize(); self.connector.confirm()
        context = dict(producer_id='p', channel_account_id='a', app_id='app', chat_id='chat',
                       project_id='project', device_id='device-1', generation=1)
        for changes in ({'device_id': 'other'}, {'generation': 2}, {'token': 'secret'}):
            self.peer.config['automation_identity_contexts'] = [dict(context, **changes)]
            with self.assertRaises(ConnectorError): self.connector.list_identity_contexts()
        self.peer.config['automation_identity_contexts'] = [context]
        with self.assertRaises(ConnectorError): self.connector.identity_context('p', 'other')
        original = self.peer.request
        def changed(*args, **kwargs):
            result = original(*args, **kwargs)
            self.store.write('revocation_requested.json', {'requested': True})
            return result
        self.peer.request = changed
        with self.assertRaises(ConnectorError): self.connector.list_identity_contexts()
        self.assertIsNone(self.connector.current_binding())
        self.tunnel.close.assert_not_called()

    def test_identity_contexts_require_current_binding(self):
        self.authorize(); self.connector.confirm()
        context = dict(producer_id='p', channel_account_id='a', app_id='app', chat_id='chat',
                       project_id='project', device_id='device-1', generation=1)
        self.peer.config['automation_identity_contexts'] = [context]
        self.assertEqual(self.connector.identity_context('p', 'project'),
                         dict(context, hub_origin=self.connector.config.hub_origin))
        self.peer.config['automation_identity_contexts'] = [context, context]
        with self.assertRaises(ConnectorError): self.connector.list_identity_contexts()

    def _identity_send_parts(self):
        context = dict(producer_id='p', channel_account_id='a', app_id='app', chat_id='chat',
                       project_id='project', device_id='device-1', generation=1,
                       hub_origin=self.connector.config.hub_origin)
        challenge = {'challenge_id': 'ab' * 16, 'nonce': 'local-nonce', 'expires_at': '2026-11-15T12:00:00+00:00'}
        expected = {key: context[key] for key in (
            'producer_id', 'project_id', 'channel_account_id', 'app_id', 'chat_id', 'device_id', 'generation')}
        status = {'attempt_id': 'cd' * 16, 'challenge_id': challenge['challenge_id'], 'state': 'queued',
                  'expires_at': challenge['expires_at'], 'context': dict(expected), 'message_id': None}
        return context, challenge, expected, status

    def test_identity_send_propagates_expected_context_once(self):
        self.authorize(); self.connector.confirm()
        context, challenge, expected, status = self._identity_send_parts()
        seen = []
        def request(method, path, body=None, token=None, **kwargs):
            seen.append((method, path, body, token))
            return dict(status, context=dict(expected))
        self.peer.request = request
        result = self.connector.register_identity_send(context, challenge)
        self.assertEqual(seen, [('POST', '/remote/desktop/identity-send/register', {
            'producer_id': 'p', 'challenge_id': challenge['challenge_id'], 'nonce': 'local-nonce',
            'expires_at': challenge['expires_at'], 'expected_context': expected}, TOKEN)])
        self.assertNotIn('hub_origin', seen[0][2]['expected_context'])
        self.assertEqual(set(result), {'attempt_id', 'challenge_id', 'state', 'expires_at', 'context', 'message_id'})
        self.assertEqual(result['state'], 'queued')
        self.assertNotIn('nonce', result)
        seen.clear()
        self.assertEqual(self.connector.identity_send_status(challenge['challenge_id'])['challenge_id'], challenge['challenge_id'])
        self.assertEqual(seen, [('POST', '/remote/desktop/identity-send/status',
                                 {'challenge_id': challenge['challenge_id']}, TOKEN)])
        seen.clear()
        def sent_request(method, path, body=None, token=None, **kwargs):
            seen.append((method, path, body, token))
            return dict(status, state='sent', message_id='card-1', context=dict(expected))
        self.peer.request = sent_request
        self.assertEqual(self.connector.identity_send_status(challenge['challenge_id'])['message_id'], 'card-1')
        self.assertEqual(len(seen), 1)

    def test_identity_send_rejects_changed_credential_and_bad_status(self):
        self.authorize(); self.connector.confirm()
        context, challenge, expected, status = self._identity_send_parts()
        original = self.store.read
        def changed(method, path, body=None, token=None, **kwargs):
            credential = original('credentials.bin', protected=True)
            self.store.write('credentials.bin', dict(credential, control_token='B' * 43), protected=True)
            return dict(status, context=dict(expected))
        self.peer.request = changed
        with self.assertRaises(ConnectorError) as caught:
            self.connector.register_identity_send(context, challenge)
        self.assertEqual(caught.exception.code, 'remote_identity_context_changed')
        self.assertEqual(caught.exception.status, 0)
        self.store.write('credentials.bin', original('credentials.bin', protected=True), protected=True)
        for label, response in (
                ('extra', dict(status, token='secret')),
                ('challenge', dict(status, challenge_id='ff' * 16)),
                ('context', dict(status, context=dict(expected, chat_id='other'))),
                ('bool-generation', dict(status, context=dict(expected, generation=True))),
                ('queued-message', dict(status, message_id='card')),
                ('sent-empty', dict(status, state='sent', message_id=''))):
            with self.subTest(label=label):
                self.peer.request = lambda *args, **kwargs: response
                with self.assertRaises(ConnectorError) as caught:
                    self.connector.register_identity_send(context, challenge)
                self.assertEqual(caught.exception.code, 'remote_response_invalid')

    def test_identity_send_precheck_and_explicit_errors_do_not_retry(self):
        self.authorize(); self.connector.confirm()
        context, challenge, expected, status = self._identity_send_parts()
        calls = []
        self.peer.request = lambda *args, **kwargs: calls.append(args)
        for changes in ({'device_id': 'other'}, {'generation': 2}, {'hub_origin': 'https://other.example.test'}):
            with self.subTest(changes=tuple(changes)):
                with self.assertRaises(ConnectorError) as caught:
                    self.connector.register_identity_send(dict(context, **changes), challenge)
                self.assertEqual(caught.exception.status, 409)
        self.assertEqual(calls, [])
        for error in (ConnectorError('identity_send_context_changed', 409), ConnectorError('remote_network_unavailable'),
                      ConnectorError('not_found', 404)):
            with self.subTest(code=error.code):
                seen = []
                def request(*args, **kwargs):
                    seen.append(args[1])
                    raise error
                self.peer.request = request
                method = self.connector.identity_send_status if error.status == 404 else self.connector.register_identity_send
                arguments = (challenge['challenge_id'],) if error.status == 404 else (context, challenge)
                with self.assertRaises(ConnectorError) as caught:
                    method(*arguments)
                self.assertEqual((caught.exception.code, caught.exception.status), (error.code, error.status))
                self.assertEqual(len(seen), 1)


    def _selected_peer(self):
        credential = dict(device_id='device-1', generation=1, credential_revision=1, control_token=TOKEN)
        self.store.write('credentials.bin', credential, protected=True)
        self.binding = self.connector.current_binding()
        self.config_call = ('GET', '/remote/desktop/config', None)
        self.claim_call = ('POST', '/remote/desktop/automation/claim-selected', {
            'selection_version': 2, 'device_id': 'device-1', 'generation': 1, 'credential_revision': 1,
            'expected_message_id': 'm', 'event_id': 'e'})
        self.ack_call = ('POST', '/remote/desktop/automation/ack', {'message_id': 'm', 'lease_id': 'l'})
        self.envelope = dict(id='m', event_id='e', source='s', payload={}, lease_id='l', lease_expires_at=1.)
        self.replies = {
            'config': dict(CONFIG, automation_claim_selected_version=2),
            'claim-selected': {'message': self.envelope},
            'ack': {'id': 'm', 'state': 'acknowledged'},
        }
        self.calls = []

        def request(method, path, body=None, token=None):
            self.assertTrue(token == TOKEN)
            self.calls.append((method, path, deepcopy(body)))
            reply = self.replies[path.rsplit('/', 1)[-1]]
            if isinstance(reply, Exception):
                raise reply
            return reply() if callable(reply) else reply

        self.peer.request = request

    def test_selected_claim_rechecks_config_and_only_acks_the_persisted_lease(self):
        self._selected_peer()
        self.assertIs(self.connector.supports_selected_claim(self.binding), True)
        self.assertEqual(self.connector.claim_selected(self.binding, 'm', 'e'), self.envelope)
        self.assertEqual(self.calls, [self.config_call, self.config_call, self.claim_call])
        self.assertIs(type(self.calls[-1][2]['selection_version']), int)
        self.replies['config'] = dict(CONFIG)
        self.assertEqual(self.connector.acknowledge_selected(self.binding, 'm', 'l'), self.replies['ack'])
        self.assertEqual(self.calls, [self.config_call, self.config_call, self.claim_call, self.ack_call])

    def test_selected_claim_rejects_legacy_or_unknown_versions_without_fallback(self):
        self._selected_peer()
        for capabilities in ({}, {'automation_claim_selected': True},
                             *({'automation_claim_selected_version': v} for v in (True, '2', 2., 1, 3))):
            with self.subTest(capabilities=capabilities):
                self.calls.clear()
                self.replies['config'] = dict(CONFIG, **capabilities)
                self.assertIs(self.connector.supports_selected_claim(self.binding), False)
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_selection_unsupported'):
                    self.connector.claim_selected(self.binding, 'm', 'e')
                self.assertEqual(self.calls, [self.config_call, self.config_call])

    def test_selected_claim_downgrade_never_retries_a_different_request(self):
        self._selected_peer()
        self.assertTrue(self.connector.supports_selected_claim(self.binding))
        self.replies['config'] = dict(CONFIG, automation_claim_selected=True)
        with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_selection_unsupported'):
            self.connector.claim_selected(self.binding, 'm', 'e')
        self.assertEqual(self.calls, [self.config_call, self.config_call])
        self.replies['config'] = dict(CONFIG, automation_claim_selected_version=2)
        for error in (ConnectorError('invalid_request_fields', 400), ConnectorError('not_found', 404)):
            with self.subTest(error=error.code):
                self.calls.clear()
                self.replies['claim-selected'] = error
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_selection_unsupported'):
                    self.connector.claim_selected(self.binding, 'm', 'e')
                self.assertEqual(self.calls, [self.config_call, self.claim_call])

    def test_selected_mailbox_requires_matching_local_and_remote_binding(self):
        self._selected_peer()
        for change in ({'device_id': 'other'}, {'generation': 2}, {'credential_revision': 2},
                       {'generation': True}, {'credential_revision': 1.}):
            with self.subTest(change=change):
                self.calls.clear()
                binding = dict(self.binding, **change)
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_binding_changed'):
                    self.connector.acknowledge_selected(binding, 'm', 'l')
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_binding_changed'):
                    self.connector.claim_selected(binding, 'm', 'e')
                self.assertEqual(self.calls, [])
                self.replies['config'] = dict(CONFIG, **change)
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_binding_changed'):
                    self.connector.supports_selected_claim(self.binding)
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_binding_changed'):
                    self.connector.claim_selected(self.binding, 'm', 'e')
                self.assertEqual(self.calls, [self.config_call, self.config_call])
        self.calls.clear()
        with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_binding_changed'):
            self.connector.supports_selected_claim(dict(self.binding, hub_origin='https://other.example.test'))
        self.assertEqual(self.calls, [])

    def test_selected_mailbox_rechecks_authority_after_each_network_wait(self):
        self._selected_peer()
        config = self.connector.config
        credential = self.store.read('credentials.bin', protected=True)
        for phase, expected in (('config', [self.config_call]), ('claim-selected', [self.config_call, self.claim_call]),
                                ('ack', [self.ack_call])):
            reply = self.replies[phase]
            for change in ('stop', 'revoke', 'token', 'generation', 'config'):
                with self.subTest(phase=phase, change=change):
                    self.calls.clear()

                    def changed():
                        if change == 'stop':
                            self.connector._stop.set()
                        elif change == 'revoke':
                            self.store.write('revocation_requested.json', {'requested': True})
                        elif change == 'token':
                            self.store.write('credentials.bin', dict(credential, control_token='B' * 43), protected=True)
                        elif change == 'generation':
                            self.store.write('credentials.bin', dict(credential, generation=True), protected=True)
                        else:
                            self.connector.config = SimpleNamespace(hub_origin='https://other.example.test')
                        return reply

                    self.replies[phase] = changed
                    try:
                        with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_binding_changed'):
                            if phase == 'ack':
                                self.connector.acknowledge_selected(self.binding, 'm', 'l')
                            else:
                                self.connector.claim_selected(self.binding, 'm', 'e')
                        self.assertEqual(self.calls, expected)
                    finally:
                        self.replies[phase] = reply
                        self.connector._stop.clear()
                        self.store.clear('revocation_requested.json')
                        self.store.write('credentials.bin', credential, protected=True)
                        self.connector.config = config

    def test_selected_mailbox_only_accepts_matching_single_message_and_ack(self):
        self._selected_peer()
        self.replies['claim-selected'] = {'message': None}
        self.assertIsNone(self.connector.claim_selected(self.binding, 'm', 'e'))
        self.assertEqual(self.calls, [self.config_call, self.claim_call])
        for reply in (None, {}, {'message': []}, {'message': None, 'messages': []},
                      {'message': dict(self.envelope, id='other')}, {'message': dict(self.envelope, event_id='other')}):
            with self.subTest(claim=reply):
                self.calls.clear()
                self.replies['claim-selected'] = reply
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_response_invalid'):
                    self.connector.claim_selected(self.binding, 'm', 'e')
                self.assertEqual(self.calls, [self.config_call, self.claim_call])
        for reply in ({'id': 'other', 'state': 'acknowledged'}, {'id': 'm', 'state': 'pending'}):
            with self.subTest(ack=reply):
                self.calls.clear()
                self.replies['ack'] = reply
                with self.assertRaisesRegex(ConnectorError, 'remote_mailbox_response_invalid'):
                    self.connector.acknowledge_selected(self.binding, 'm', 'l')
                self.assertEqual(self.calls, [self.ack_call])

    def test_selected_mailbox_preserves_remote_errors_without_retry(self):
        self._selected_peer()
        for phase, code, status, expected in (
                ('config', 'invalid_control_token', 401, [self.config_call]),
                ('claim-selected', 'membership_required', 403, [self.config_call, self.claim_call]),
                ('claim-selected', 'remote_network_unavailable', 0, [self.config_call, self.claim_call]),
                ('claim-selected', 'storage_unavailable', 500, [self.config_call, self.claim_call]),
                ('ack', 'mailbox_lease_expired', 409, [self.ack_call]),
                ('ack', 'remote_network_unavailable', 0, [self.ack_call])):
            with self.subTest(phase=phase, code=code):
                self.calls.clear()
                reply = self.replies[phase]
                self.replies[phase] = ConnectorError(code, status)
                with self.assertRaises(ConnectorError) as caught:
                    if phase == 'ack':
                        self.connector.acknowledge_selected(self.binding, 'm', 'l')
                    else:
                        self.connector.claim_selected(self.binding, 'm', 'e')
                self.assertEqual((caught.exception.code, caught.exception.status), (code, status))
                self.assertEqual(self.calls, expected)
                self.replies[phase] = reply

    def test_selected_mailbox_rejects_invalid_ids_before_network(self):
        self._selected_peer()
        for invalid in ('', 1, 'x' * 257):
            with self.assertRaisesRegex(ConnectorError, 'invalid_mailbox_selection'):
                self.connector.claim_selected(self.binding, 'm', invalid)
            with self.assertRaisesRegex(ConnectorError, 'invalid_mailbox_selection'):
                self.connector.claim_selected(self.binding, invalid, 'e')
        with self.assertRaisesRegex(ConnectorError, 'invalid_mailbox_ack'):
            self.connector.acknowledge_selected(self.binding, 'm', 'x' * 129)
        self.assertEqual(self.calls, [])

    def test_inflight_identity_or_stop_changes_preserve_durable_pending(self):
        from control_everything.workspace.store import WorkspaceStore
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        self.authorize()
        self.connector.confirm()
        original = self.peer.request
        credential = self.store.read('credentials.bin', protected=True)
        for phase, change in (('claim', 'credential'), ('ack', 'credential'), ('ack', 'stop'), ('ack', 'revoke')):
            with self.subTest(phase=phase, change=change):
                inbox = RemoteAutomationInbox(WorkspaceStore(self.store.root / (phase + change + '.db'), profile=True))
                self.connector.mailbox_sink = inbox
                def request(method, path, body=None, token=None, **kwargs):
                    if path.endswith('/automation/' + phase):
                        if change == 'credential':
                            self.store.write('credentials.bin', {**credential, 'credential_revision': 2}, protected=True)
                        elif change == 'stop':
                            self.connector._stop.set()
                        else:
                            self.store.write('revocation_requested.json', {'pending': True})
                    if path.endswith('/automation/claim'):
                        return {'message': dict(id='m', source='s', event_id='e', payload={}, lease_id='l', lease_expires_at=0.)}
                    if path.endswith('/automation/ack'):
                        return {'id': 'm', 'state': 'acknowledged'}
                    return original(method, path, body, token, **kwargs)
                self.peer.request = request
                self.connector.connect(8766, 12345)
                with inbox.store.connection() as db:
                    rows = db.execute('SELECT ack_state FROM automation_remote_inbox').fetchall()
                    self.assertEqual([row[0] for row in rows], [] if phase == 'claim' else ['pending'])
                self.connector._stop.clear()
                self.store.clear('revocation_requested.json')
                self.store.write('credentials.bin', credential, protected=True)

    def test_connector_stale_lease_then_claims_new_lease_without_duplicate_row(self):
        from control_everything.workspace.store import WorkspaceStore
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        self.authorize()
        self.connector.confirm()
        inbox = RemoteAutomationInbox(WorkspaceStore(self.store.root / 'stale.db', profile=True))
        self.connector.mailbox_sink = inbox
        original = self.peer.request
        claims, acks = [], []
        def request(method, path, body=None, token=None, **kwargs):
            if path.endswith('/automation/claim'):
                lease = 'lease' + str(len(claims))
                claims.append(lease)
                return {'message': dict(id='m', source='s', event_id='e', payload={}, lease_id=lease, lease_expires_at=0.)}
            if path.endswith('/automation/ack'):
                acks.append(body['lease_id'])
                if len(acks) == 1:
                    raise ConnectorError('mailbox_lease_changed', 409)
                return {'id': 'm', 'state': 'acknowledged'}
            return original(method, path, body, token, **kwargs)
        self.peer.request = request
        self.connector.connect(8766, 12345)
        with inbox.store.connection() as db:
            self.assertEqual(db.execute('SELECT ack_state FROM automation_remote_inbox').fetchone()[0], 'lease_stale')
        self.connector.connect(8766, 12345)
        with inbox.store.connection() as db:
            rows = db.execute('SELECT ack_state,lease_id FROM automation_remote_inbox').fetchall()
            self.assertEqual([tuple(row) for row in rows], [('acknowledged', 'lease1')])
        self.assertEqual(acks, ['lease0', 'lease1'])

    def test_claim_stop_or_revocation_never_persists_or_acks(self):
        self.authorize()
        self.connector.confirm()
        original = self.peer.request
        for kind in ('stop', 'revoke'):
            with self.subTest(kind=kind):
                sink = Mock()
                sink.pending_ack.return_value = None
                self.connector.mailbox_sink = sink
                calls = []
                def request(method, path, body=None, token=None, **kwargs):
                    if '/automation/' in path:
                        calls.append(path)
                        if kind == 'stop':
                            self.connector._stop.set()
                        else:
                            self.store.write('revocation_requested.json', {'pending': True})
                        return {'message': {'id': 'm'}}
                    return original(method, path, body, token, **kwargs)
                self.peer.request = request
                self.connector.connect(8766, 12345)
                sink.receive.assert_not_called()
                self.assertEqual(calls, ['/remote/desktop/automation/claim'])
                self.connector._stop.clear()
                self.store.clear('revocation_requested.json')

    def test_receive_failure_never_acknowledges(self):
        self.authorize()
        self.connector.confirm()
        sink = Mock()
        sink.pending_ack.return_value = None
        sink.receive.side_effect = RuntimeError('synthetic persistence failure')
        self.connector.mailbox_sink = sink
        original = self.peer.request
        calls = []
        def request(method, path, body=None, token=None, **kwargs):
            if '/automation/' in path:
                calls.append(path)
                return {'message': {'id': 'm'}}
            return original(method, path, body, token, **kwargs)
        self.peer.request = request
        status = self.connector.connect(8766, 12345)
        self.assertEqual(status['state'], 'online')
        self.assertEqual(status['mailbox_code'], 'remote_mailbox_receipt_failed')
        self.assertEqual(calls, ['/remote/desktop/automation/claim'])
        sink.acknowledge.assert_not_called()
        self.connector.on_mailbox = Mock()
        self.connector.connect(8766, 12345)
        self.connector.on_mailbox.assert_not_called()

    def test_conflict_is_dead_lettered_and_the_next_message_is_acked(self):
        self.authorize()
        self.connector.confirm()
        sink = Mock()
        sink.pending_ack.return_value = None

        def receive(binding, message):
            if message['id'] == 'poison':
                raise ValueError('remote_mailbox_conflict')
            return {'ack': {'message_id': message['id'], 'lease_id': message['lease_id']}}

        sink.receive.side_effect = receive
        self.connector.mailbox_sink = sink
        original = self.peer.request
        calls = []

        def request(method, path, body=None, token=None, **kwargs):
            if path.endswith('/automation/claim'):
                calls.append(('claim', body.get('limit')))
                poison = {'id': 'poison', 'lease_id': 'lease-poison', 'source': 's', 'event_id': 'e',
                          'payload': {}, 'lease_expires_at': 1}
                nxt = {'id': 'next', 'lease_id': 'lease-next', 'source': 's', 'event_id': 'f',
                       'payload': {}, 'lease_expires_at': 1}
                return {'message': poison, 'messages': [poison, nxt]}
            if path.endswith('/automation/reject'):
                calls.append(('reject', body['reason']))
                return {'id': body['message_id'], 'state': 'dead_lettered'}
            if path.endswith('/automation/ack'):
                calls.append(('ack', body['message_id']))
                return {'id': body['message_id'], 'state': 'acknowledged'}
            return original(method, path, body, token, **kwargs)

        self.peer.request = request
        status = self.connector.connect(8766, 12345)
        self.assertEqual(status['state'], 'online')
        self.assertEqual(calls, [('claim', 8), ('reject', 'remote_mailbox_conflict'), ('ack', 'next')])
        sink.acknowledge.assert_called_once()

    def test_received_mailbox_wakes_the_consumer_once(self):
        self.authorize()
        self.connector.confirm()
        sink = Mock()
        sink.pending_ack.return_value = None
        sink.receive.return_value = {'ack': {'message_id': 'm', 'lease_id': 'l'}}
        self.connector.mailbox_sink = sink
        self.connector.on_mailbox = Mock()
        original = self.peer.request
        def request(method, path, body=None, token=None, **kwargs):
            if path.endswith('/automation/claim'):
                return {'message': {'id': 'm'}}
            if path.endswith('/automation/ack'):
                return {'id': 'm', 'state': 'acknowledged'}
            return original(method, path, body, token, **kwargs)
        self.peer.request = request
        self.connector.connect(8766, 12345)
        self.connector.on_mailbox.assert_called_once_with()

    def test_stale_lease_storage_failure_preserves_online_connection(self):
        self.authorize()
        self.connector.confirm()
        sink = Mock()
        sink.pending_ack.return_value = {'message_id': 'm', 'lease_id': 'l'}
        sink.expire_lease.side_effect = RuntimeError('synthetic locked database')
        self.connector.mailbox_sink = sink
        original = self.peer.request
        def request(method, path, body=None, token=None, **kwargs):
            if path.endswith('/automation/ack'):
                raise ConnectorError('mailbox_lease_changed', 409)
            return original(method, path, body, token, **kwargs)
        self.peer.request = request
        self.assertEqual(self.connector.connect(8766, 12345)['state'], 'online')
        self.assertEqual(self.connector.mailbox_code, 'remote_mailbox_receipt_failed')
        sink.acknowledge.assert_not_called()
        self.assertEqual(self.connector.connect(8766, 12345)['state'], 'online')
        self.assertEqual(sink.expire_lease.call_count, 2)

    def test_connect_persists_before_ack(self):
        from control_everything.workspace.store import WorkspaceStore
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        self.authorize()
        self.connector.confirm()
        inbox = RemoteAutomationInbox(WorkspaceStore(self.store.root / 'inbox-test.db', profile=True))
        self.connector.mailbox_sink = inbox
        original = self.peer.request
        def request(method, path, body=None, token=None, **kwargs):
            if path.endswith('/automation/claim'):
                return {'message': dict(id='m', source='s', event_id='e', payload={},
                                        lease_id='lease', lease_expires_at=100.)}
            if path.endswith('/automation/ack'):
                with inbox.store.connection() as db:
                    self.assertEqual(db.execute('SELECT state FROM automation_remote_inbox').fetchone()[0],
                                     'pending_validation')
                self.assertEqual(token, TOKEN)
                return {'id': body['message_id'], 'state': 'acknowledged'}
            return original(method, path, body, token, **kwargs)
        self.peer.request = request
        self.connector.connect(8766, 12345)
        with inbox.store.connection() as db:
            row = db.execute('SELECT ack_state FROM automation_remote_inbox').fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(row[0], 'acknowledged')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name).resolve()
        api = SimpleNamespace(owner=Mock(return_value=1), close=Mock())
        self.store = ConnectorStore(root, protector=Protector(), secure_directory=lambda p: None, api=api)
        self.store.write("installation.json", {"installation_id": "installation-1"})
        self.peer, self.clock = Peer(), [0]
        keys = SimpleNamespace(ensure=lambda store: dict(IDENTITY), sign=Mock(return_value="SSHSIG fixture"))
        config = SimpleNamespace(issuer="https://identity.example.test/realms/team", hub_origin="https://workbench.example.test", client_id="workbench-desktop", ssh_executable=root/'ssh.exe', keygen_executable=root/'ssh-keygen.exe')
        self.tunnel = SimpleNamespace(running=True, start=Mock(), close=Mock())
        self.connector = RemoteConnector(config, self.store, peer=self.peer, keys=keys, now=lambda: self.clock[0], tunnel_factory=lambda c: self.tunnel)
        self.connector._stop = ClockStop(self.clock)

    def authorize(self): self.connector._authorize()

    def signed_in_account(self):
        self.peer.identity.update(admin=False, membership='active')
        peer = SimpleNamespace(config=self.connector.config, request=self.peer.request)
        account = RemoteAccount(peer, self.store, clock=lambda: self.clock[0])
        account._save({'access_token': 'account-access-token', 'refresh_token': 'account-refresh-token', 'expires_in': 60})
        return account

    def test_account_session_reuses_login_and_requires_local_confirmation(self):
        account = self.signed_in_account()
        status = self.connector.begin_account_authorization(account)
        self.assertEqual(status['state'], 'awaiting_local_confirmation')
        self.assertEqual(status['account']['sub'], 'subject-A')
        self.assertFalse(any(call[1] == '/auth/device' or call[1].endswith('/enrollment') for call in self.peer.calls))
        self.assertIsNone(self.connector._oauth)
        self.assertIsNone(self.connector._oauth_refresh)
        self.assertNotIn('account-access-token', json.dumps(status))
        self.connector.confirm()
        self.assertEqual(self.connector.status()['state'], 'connecting')
        self.assertEqual(len([c for c in self.peer.calls if c[1].endswith('/identity')]), 2)

    def test_account_confirmation_rejects_logout_new_login_or_changed_membership(self):
        for scenario in ('logout', 'login', 'identity', 'membership'):
            with self.subTest(scenario=scenario):
                account = self.signed_in_account()
                self.peer.identity['account']['sub'] = 'subject-A'
                self.peer.identity['membership'] = 'active'
                self.connector.begin_account_authorization(account)
                if scenario == 'logout':
                    account.logout()
                elif scenario == 'login':
                    with unittest.mock.patch('control_everything.integrations.remote_account.threading.Thread'):
                        account.authorize()
                    account._save({'access_token': 'new-account-access', 'refresh_token': 'new-account-refresh', 'expires_in': 60})
                elif scenario == 'identity':
                    self.peer.identity['account']['sub'] = 'subject-B'
                else:
                    self.peer.identity['membership'] = 'inactive'
                with self.assertRaises(ConnectorError):
                    self.connector.confirm()
                self.assertFalse(any(c[1].endswith('/enrollment') for c in self.peer.calls))

    def test_account_session_recovery_keeps_pending_and_version_checks(self):
        account = self.signed_in_account()
        self.peer.match = {'device_id':'device-1', 'generation':1, 'credential_revision':1, 'recoverable':True}
        self.peer.complete_revision = 2
        self.store.write('pending.json', {'operation':'bind'})
        status = self.connector.begin_account_authorization(account)
        self.assertEqual(status['operation'], 'recover')
        self.connector.confirm()
        self.assertIsNone(self.store.read('pending.json'))
        self.assertEqual(self.store.read('credentials.bin', protected=True)['credential_revision'], 2)

    def test_other_account_cannot_enroll_over_saved_computer_credentials(self):
        credential = {'device_id': 'device-A', 'generation': 1, 'credential_revision': 1, 'control_token': TOKEN}
        self.store.write('credentials.bin', credential, protected=True)
        before = (self.store.root / 'credentials.bin').read_bytes()
        self.peer.identity['account']['sub'] = 'subject-B'
        account = self.signed_in_account()
        with self.assertRaisesRegex(ConnectorError, 'remote_disconnect_required') as caught:
            self.connector.begin_account_authorization(account)
            self.connector.confirm()
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(self.connector.status()['code'], 'remote_disconnect_required')
        self.assertEqual((self.store.root / 'credentials.bin').read_bytes(), before)
        self.assertIsNone(self.store.read('pending.json'))
        self.assertEqual([call[1] for call in self.peer.calls if '/enrollment' in call[1]],
                         ['/remote/desktop/enrollment/status'])

    def test_legacy_authorization_keeps_old_credentials_and_pending_for_other_account(self):
        credential = {'device_id': 'device-A', 'generation': 1, 'credential_revision': 2, 'control_token': TOKEN}
        self.store.write('credentials.bin', credential, protected=True)
        self.store.write('pending.json', {'challenge_id': 'retained', 'operation': 'recover'})
        before = {name: (self.store.root / name).read_bytes() for name in ('credentials.bin', 'pending.json')}
        self.peer.identity['account']['sub'] = 'subject-B'
        self.authorize()
        self.assertEqual(self.connector.status()['code'], 'remote_disconnect_required')
        with self.assertRaisesRegex(ConnectorError, 'remote_confirmation_required'):
            self.connector.confirm()
        self.assertEqual({name: (self.store.root / name).read_bytes() for name in before}, before)
        self.assertEqual([call[1] for call in self.peer.calls if '/enrollment' in call[1]],
                         ['/remote/desktop/enrollment/status'])

    def test_recovery_rejects_a_different_saved_device_or_generation_before_enrollment(self):
        credential = {'device_id': 'device-1', 'generation': 1, 'credential_revision': 1, 'control_token': TOKEN}
        self.store.write('credentials.bin', credential, protected=True)
        self.store.write('pending.json', {'challenge_id': 'retained', 'operation': 'recover'})
        before = {name: (self.store.root / name).read_bytes() for name in ('credentials.bin', 'pending.json')}
        account = self.signed_in_account()
        for field, value in (('device_id', 'device-2'), ('generation', 2)):
            with self.subTest(field=field):
                self.peer.match = {'device_id': 'device-1', 'generation': 1,
                                   'credential_revision': 1, 'recoverable': True, field: value}
                self.peer.calls.clear()
                with self.assertRaisesRegex(ConnectorError, 'remote_disconnect_required') as caught:
                    self.connector.begin_account_authorization(account)
                self.assertEqual(caught.exception.status, 409)
                self.assertEqual({name: (self.store.root / name).read_bytes() for name in before}, before)
                self.assertEqual([call[1] for call in self.peer.calls if '/enrollment' in call[1]],
                                 ['/remote/desktop/enrollment/status'])

    def test_same_computer_recovers_when_server_revision_is_ahead_of_saved_credential(self):
        self.store.write('credentials.bin', {'device_id': 'device-1', 'generation': 1,
                         'credential_revision': 1, 'control_token': TOKEN}, protected=True)
        self.store.write('pending.json', {'challenge_id': 'lost-reply', 'operation': 'recover'})
        self.peer.match = {'device_id': 'device-1', 'generation': 1, 'credential_revision': 2, 'recoverable': True}
        self.peer.complete_revision = 3
        account = self.signed_in_account()
        self.assertEqual(self.connector.begin_account_authorization(account)['operation'], 'recover')
        self.connector.confirm()
        self.assertEqual(self.store.read('credentials.bin', protected=True),
                         {'device_id': 'device-1', 'generation': 1, 'credential_revision': 3, 'control_token': TOKEN})
        self.assertIsNone(self.store.read('pending.json'))
        self.assertEqual([call[1] for call in self.peer.calls if '/enrollment' in call[1]],
                         ['/remote/desktop/enrollment/status', '/remote/desktop/enrollment/recover',
                          '/remote/desktop/enrollment/challenge-1/complete'])

    def test_account_refresh_owned_only_by_account_and_legacy_confirmation_rechecks_member(self):
        account = self.signed_in_account()
        self.connector.begin_account_authorization(account)
        self.clock[0] += 45
        self.peer.tokens = [{'access_token': 'new-account-access', 'refresh_token': 'new-account-refresh', 'expires_in': 120}]
        self.connector.confirm()
        refreshes = [c for c in self.peer.calls if c[1] == '/token']
        self.assertEqual(len(refreshes), 1)
        self.assertEqual(account._tokens['refresh_token'], 'new-account-refresh')
        self.assertIsNone(self.connector._oauth_refresh)
        self.peer.match = {'device_id': 'device-1', 'generation': 1, 'credential_revision': 1, 'recoverable': True}
        self.authorize()
        self.peer.identity['member_active'] = False
        with self.assertRaisesRegex(ConnectorError, 'remote_membership_required'):
            self.connector.confirm()

    def test_logout_waits_for_confirmation_using_account_session(self):
        account = self.signed_in_account()
        self.connector.begin_account_authorization(account)
        entered, release, logged_out = threading.Event(), threading.Event(), threading.Event()
        request = self.peer.request
        def blocking_request(method, path, body=None, token=None, **kwargs):
            if path.endswith('/enrollment'):
                entered.set()
                if not release.wait(5):
                    raise RuntimeError('confirmation timeout')
            return request(method, path, body, token, **kwargs)
        self.peer.request = blocking_request
        errors = []
        def confirm():
            try:
                self.connector.confirm()
            except Exception as error:
                errors.append(error)
        confirmation = threading.Thread(target=confirm)
        logout = threading.Thread(target=lambda: (account.logout(), logged_out.set()))
        confirmation.start()
        self.assertTrue(entered.wait(5))
        logout.start()
        try:
            self.assertFalse(logged_out.wait(.1))
        finally:
            release.set()
            confirmation.join(5)
            logout.join(5)
        self.assertFalse(confirmation.is_alive() or logout.is_alive())
        self.assertEqual(errors, [])
        self.assertTrue(logged_out.is_set())

    def test_confirmation_renews_expired_device_access_and_keeps_tokens_private(self):
        self.peer.tokens = [{'access_token': 'old-access', 'refresh_token': 'first-refresh', 'expires_in': 60}]
        self.authorize()
        self.clock[0] += 90
        self.peer.tokens = [{'access_token': 'new-access', 'refresh_token': 'rotated-refresh', 'expires_in': 60}]
        self.connector.confirm()
        refreshes = [call for call in self.peer.calls if call[1] == '/token' and call[2]['grant_type'] == 'refresh_token']
        self.assertEqual(len(refreshes), 1)
        self.assertEqual(refreshes[0][2]['refresh_token'], 'first-refresh')
        enrollments = [call for call in self.peer.calls if call[1].endswith('/enrollment') or call[1].endswith('/complete')]
        self.assertTrue(all(call[3] == 'new-access' for call in enrollments))
        self.assertIsNone(self.connector._oauth_refresh)
        self.assertIsNone(self.connector._oauth_deadline)
        self.assertNotIn('refresh', json.dumps(self.connector.status()))

    def test_expired_confirmation_rejects_changed_account_before_enrollment(self):
        self.authorize()
        self.clock[0] += 4000
        self.peer.identity['account']['sub'] = 'different-subject'
        with self.assertRaisesRegex(ConnectorError, 'remote_identity_changed'):
            self.connector.confirm()
        self.assertFalse(any(call[1].endswith('/enrollment') for call in self.peer.calls))
        self.connector.keys.sign.assert_not_called()
        self.assertIsNone(self.store.read('pending.json'))

    def test_failed_refresh_does_not_enroll_or_keep_refresh_credentials(self):
        self.authorize()
        self.clock[0] += 4000
        self.peer.tokens = [ConnectorError('invalid_grant', 400)]
        with self.assertRaisesRegex(ConnectorError, 'invalid_grant'):
            self.connector.confirm()
        self.assertFalse(any(call[1].endswith('/enrollment') for call in self.peer.calls))
        self.connector.keys.sign.assert_not_called()
        self.assertIsNone(self.connector._oauth_refresh)

    def test_status_exposes_configured_portal_without_authorization_or_credentials(self):
        status = self.connector.status()
        self.assertEqual(status['portal_url'], 'https://workbench.example.test/remote')
        self.assertEqual(status['state'], 'unbound')
        self.assertEqual(self.peer.calls, [])
        self.assertNotIn('account', status)
        self.assertNotIn('token', json.dumps(status))

    def test_authorization_pending_and_slow_down_use_worker_interval(self):
        self.peer.tokens = [ConnectorError('authorization_pending'), ConnectorError('slow_down')]
        self.authorize()
        self.assertEqual(self.connector._stop.waits, [1,1,6])
        self.assertEqual(self.connector.status()['state'], 'awaiting_local_confirmation')
        self.assertFalse(any(c[1].endswith('/enrollment') for c in self.peer.calls))
        self.assertNotIn('fixture-oauth', json.dumps(self.connector.status()))

    def test_access_denied_and_expired_stop_without_enrollment(self):
        for code in ['access_denied','expired_token']:
            self.peer.tokens = [ConnectorError(code)]
            self.authorize()
            self.assertEqual(self.connector.status()['code'], code)
            self.assertIsNone(self.connector._oauth)

    def test_deadline_stops_pending_poll(self):
        self.peer.tokens = [ConnectorError('authorization_pending') for _ in range(40)]
        self.authorize()
        self.assertEqual(self.connector.status()['code'], 'expired_token')
        self.assertEqual(sum(c[1]=='/token' for c in self.peer.calls),29)

    def test_untrusted_verification_origin_rejected(self):
        self.peer.verification_uri='https://attacker.example.test/device'
        self.authorize()
        self.assertEqual(self.connector.status()['code'],'remote_verification_uri_invalid')

    def test_complete_verification_uri_is_optional_and_same_origin(self):
        base = self.peer.verification_uri
        cases = [(base + '?user_code=USER-CODE', True), (None, False),
                 ('https://attacker.example.test/device', False), ('http://identity.example.test/device', False),
                 ('https://user@identity.example.test/device', False), (base + '#fragment', False),
                 (base + '\n.evil', False), ('https://identity.example.test:bad/device', False),
                 (42, False), (base + 'x' * 4096, False)]
        for index, (complete, accepted) in enumerate(cases):
            with self.subTest(case=index):
                self.peer.verification_uri_complete = complete
                observed = []
                self.connector._state = 'authorizing'
                self.connector._stop = SimpleNamespace(wait=lambda _: observed.append(self.connector.status()) or True)
                self.authorize()
                status = observed[0]
                self.assertEqual(status['verification_uri'], base)
                self.assertEqual(status['user_code'], 'USER-CODE')
                self.assertEqual(status.get('verification_uri_complete'), complete if accepted else None)
                self.assertNotIn('device_code', status)
                self.assertNotIn('token', json.dumps(status))

    def test_confirm_required_before_key_registration(self):
        with self.assertRaisesRegex(ConnectorError, 'confirmation_required'): self.connector.confirm()
        self.assertFalse(self.peer.calls)

    def test_success_protects_before_config_then_clears_pending(self):
        self.authorize()
        self.connector.confirm()
        self.assertEqual(self.connector.status()['state'],'connecting')
        self.assertTrue((self.store.root/'credentials.bin').read_bytes().startswith(b'PROTECTED:'))
        self.assertIsNone(self.store.read('pending.json'))
        self.assertIsNone(self.connector._oauth)
        self.assertEqual(self.connector.keys.sign.call_args.args[1],b'canonical stored server bytes')

    def test_complete_response_loss_requires_fresh_authorization_recovery(self):
        self.authorize()
        self.peer.complete_error=ConnectorError('remote_network_unavailable')
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.assertEqual(self.store.read('pending.json')['operation'],'bind')
        self.assertIsNone(self.store.read('credentials.bin',protected=True))
        self.peer.match={'device_id':'device-1','generation':1,'credential_revision':1,'recoverable':True}
        self.peer.complete_error=None
        self.peer.complete_revision=2
        self.authorize()
        self.assertEqual(self.connector.status()['operation'],'recover')
        self.connector.confirm()
        self.assertEqual(self.store.read('credentials.bin',protected=True)['credential_revision'],2)
        self.assertEqual(sum(c[1].endswith('/enrollment') for c in self.peer.calls),1)

    def test_config_response_loss_keeps_protected_token_and_pending(self):
        self.authorize(); self.peer.config_error=ConnectorError('remote_network_unavailable')
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.assertEqual(self.store.read('credentials.bin',protected=True)['credential_revision'],1)
        self.assertIsNotNone(self.store.read('pending.json'))
        self.connector.connect(1,2)
        self.tunnel.start.assert_not_called()

    def test_recovery_second_response_loss_advances_from_status_again(self):
        self.peer.match={'device_id':'device-1','generation':1,'credential_revision':2,'recoverable':True}
        self.authorize(); self.peer.complete_error=ConnectorError('remote_network_unavailable')
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.peer.match['credential_revision']=3
        self.peer.complete_revision=4; self.peer.complete_error=None
        self.authorize(); self.connector.confirm()
        self.assertEqual(self.store.read('credentials.bin',protected=True)['credential_revision'],4)

    def test_conflict_preserves_pending_without_retry_or_success(self):
        self.authorize(); self.peer.complete_error=ConnectorError('credential_revision_conflict',409)
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.assertIsNotNone(self.store.read('pending.json'))
        self.assertIsNone(self.connector._oauth)
        self.assertEqual(sum(c[1].endswith('/complete') for c in self.peer.calls),1)

    def test_late_response_cannot_overwrite_new_revision_or_pending(self):
        pending={'challenge_id':'c1','operation':'recover','expected_credential_revision':1,'target_device_id':'device-1','generation':1}
        self.store.write('pending.json',pending)
        newer={'device_id':'device-1','generation':1,'credential_revision':3,'control_token':TOKEN}
        self.store.write('credentials.bin',newer,protected=True)
        with self.assertRaisesRegex(ConnectorError,'stale_response'): self.connector._accept_reply(pending,{**newer,'credential_revision':2})
        self.assertEqual(self.store.read('credentials.bin',protected=True),newer)
        self.store.write('pending.json',{'challenge_id':'new'})
        with self.assertRaisesRegex(ConnectorError,'stale_response'): self.connector._accept_reply(pending,newer)

    def test_wrong_revision_device_generation_do_not_persist(self):
        self.authorize()
        self.peer.complete_revision=2
        with self.assertRaisesRegex(ConnectorError,'revision_mismatch'): self.connector.confirm()
        self.assertIsNone(self.store.read('credentials.bin',protected=True))

    def test_auth_failure_cleanup_cannot_publish_identity_binding(self):
        self.authorize(); self.connector.confirm()
        self.connector._on_revoked = Mock()
        self.peer.config_error = ConnectorError('control_token_invalid', 401)
        self.connector.connect(8766, 12345)
        self.assertEqual(self.connector.status()['state'], 'revoked')
        self.assertIsNotNone(self.store.read('credentials.bin', protected=True))
        for name in ('revocation.json', 'revocation_requested.json', 'pending.json'):
            self.assertFalse(self.store.read(name))
        self.assertIsNone(self.connector.current_binding())
        self.assertEqual(self.connector.list_identity_contexts(), [])
        with self.assertRaises(ConnectorError): self.connector.identity_context('p', 'project')

    def test_revoked_status_cannot_recover(self):
        self.peer.match={'device_id':'device-1','generation':1,'credential_revision':1,'recoverable':False}
        self.authorize()
        self.assertEqual(self.connector.status()['code'],'device_not_recoverable')
        with self.assertRaises(ConnectorError): self.connector.confirm()

    def test_backoff_is_bounded_and_revocation_never_auto_rebinds(self):
        self.authorize(); self.connector.confirm()
        self.peer.config_error=ConnectorError('remote_network_unavailable')
        for _ in range(10):
            self.clock[0]=self.connector._next_retry
            self.connector.connect(8766,12345)
            self.assertLessEqual(self.connector._next_retry-self.clock[0],60)
        self.clock[0]=self.connector._next_retry
        self.peer.config_error=ConnectorError('control_token_invalid',401)
        self.connector.connect(8766,12345)
        self.assertEqual(self.connector.status()['state'],'revoked')
        count=len(self.peer.calls); self.connector.connect(8766,12345)
        self.assertEqual(count,len(self.peer.calls))

    def test_tunnel_heartbeat_and_close_only_own_job(self):
        self.authorize(); self.connector.confirm()
        self.assertEqual(self.connector.connect(8766,12345)['state'],'online')
        self.tunnel.start.assert_called_once_with(8766,12345)
        self.connector.close(); self.tunnel.close.assert_called_once()

    def test_invalid_ssh_config_cannot_inject_options(self):
        for field,value in [('host','host\nProxyCommand evil'),('user','root -o x')]:
            config=deepcopy(CONFIG); config['ssh'][field]=value
            with self.assertRaises(ConnectorError): self.connector._tunnel_config(config)

    def test_store_os_mutex_rejects_second_process(self):
        self.store.api.owner.return_value=None
        with self.assertRaisesRegex(ConnectorError,'installation_in_use'):
            with self.store.locked(): pass

    def test_corrupt_protected_file_fails_closed(self):
        (self.store.root/'credentials.bin').write_bytes(b'plaintext')
        with self.assertRaises(ConnectorError): self.store.read('credentials.bin',protected=True)

    def test_two_directories_have_separate_pending_and_tokens(self):
        with tempfile.TemporaryDirectory() as other:
            second=ConnectorStore(Path(other).resolve(),protector=Protector(),secure_directory=lambda p:None,api=self.store.api)
            self.authorize(); self.connector.confirm()
            self.assertIsNone(second.read('credentials.bin',protected=True))
            self.assertIsNone(second.read('pending.json'))

    def test_legacy_process_binding_after_configuration_cannot_feed_isolated_connector(self):
        isolated = ConnectorStore(self.store.root / 'self-hosted', protector=Protector(),
                                  secure_directory=lambda p: None, api=self.store.api)
        peer = Peer()
        connector = RemoteConnector(self.connector.config, isolated, peer=peer, keys=self.connector.keys,
                                    now=lambda: self.clock[0])
        self.authorize()
        self.connector.confirm()
        self.store.write('account-oauth.json', {'access_token': 'legacy-account-token'}, protected=True)
        connector.connect(1, 2)
        self.assertEqual(peer.calls, [])
        self.assertIsNone(isolated.read('credentials.bin', protected=True))
        self.assertIsNone(isolated.read('account-oauth.json', protected=True))
        isolated.write('credentials.bin', {'device_id': 'device-1', 'generation': 1,
                       'credential_revision': 1, 'control_token': 'B' * 43}, protected=True)
        connector.connect(1, 2, runtime_ready=False)
        self.assertEqual(peer.calls[0][3], 'B' * 43)
        self.assertEqual(self.store.read('credentials.bin', protected=True)['control_token'], TOKEN)

    def test_dpapi_current_user_roundtrip_and_tampering(self):
        protector=DPAPI(); blob=protector.protect(b'synthetic nonpersonal fixture')
        self.assertNotIn(b'synthetic nonpersonal fixture',blob)
        self.assertEqual(protector.unprotect(blob),b'synthetic nonpersonal fixture')
        with self.assertRaises(ConnectorError): protector.unprotect(blob[:-8])

    def test_standard_ed25519_sshsig_and_private_acl(self):
        keygen=shutil.which('ssh-keygen')
        self.assertIsNotNone(keygen, 'OpenSSH ssh-keygen is required for this signature test')
        executable=Path(keygen)
        with tempfile.TemporaryDirectory() as temporary:
            store=ConnectorStore(Path(temporary).resolve())
            keys=DeviceKeys(executable)
            with store.locked():
                identity=keys.ensure(store)
                signature=keys.sign(store,b'synthetic canonical enrollment bytes')
                self.assertEqual(identity,keys.ensure(store))
            allowed=store.root/'allowed_signers'
            allowed.write_text('device '+identity['public_key']+'\n')
            signed=store.root/'signature'
            signed.write_text(signature)
            result=subprocess.run([str(executable),'-Y','verify','-f',str(allowed),'-I','device',
                '-n','control-everything-device-enrollment-v1','-s',str(signed)],
                input=b'synthetic canonical enrollment bytes',capture_output=True,
                creationflags=subprocess.CREATE_NO_WINDOW)
            self.assertEqual(result.returncode,0)
            self.assertTrue(identity['key_fingerprint'].startswith('SHA256:'))

    def test_credential_protection_failure_keeps_pending_before_token_commit(self):
        self.authorize()
        self.store.protector.protect=Mock(side_effect=ConnectorError('remote_credential_protection_failed'))
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.assertIsNotNone(self.store.read('pending.json'))
        self.assertIsNone(self.store.read('credentials.bin',protected=True))

    def test_real_os_mutex_covers_independent_store_instances(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve()
            first=ConnectorStore(root)
            second=ConnectorStore(root)
            with first.locked():
                with self.assertRaisesRegex(ConnectorError,'installation_in_use'):
                    with second.locked(): pass

    def test_remote_grant_cleanup_failure_does_not_claim_complete_revoke(self):
        self.authorize();self.connector.confirm()
        self.connector._on_revoked=Mock(side_effect=OSError('synthetic failure'))
        with self.assertRaisesRegex(ConnectorError,'cleanup_unverified'):self.connector.revoke()
        self.assertEqual(self.connector.status()['state'],'revoked')
        self.assertEqual(self.connector.status()['code'],'remote_grant_cleanup_unverified')
        self.assertIsNone(self.store.read('credentials.bin',protected=True))

    def test_inactive_member_identity_is_displayed_without_confirmation(self):
        self.peer.identity['member_active']=False
        self.authorize()
        state=self.connector.status()
        self.assertEqual(state['account']['sub'],'subject-A')
        self.assertFalse(state['member_active'])
        self.assertEqual(state['code'],'remote_membership_required')
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.assertFalse(any(c[1].endswith('/enrollment') for c in self.peer.calls))

    def test_identity_errors_never_fall_back_to_unverified_token_or_previous_name(self):
        for status in [401,403]:
            self.peer.identity_error=ConnectorError('identity_rejected',status)
            self.authorize()
            self.assertNotIn('account',self.connector.status())
            self.assertIsNone(self.connector._oauth)

    def test_missing_name_uses_subject_without_changing_owner(self):
        self.peer.identity['account'].pop('name')
        self.authorize()
        self.assertEqual(self.connector.status()['account']['name'],'subject-A')
        self.assertEqual(self.connector.status()['account']['sub'],'subject-A')

    def test_failed_grant_retirement_survives_restart_until_explicit_resume(self):
        self.authorize();self.connector.confirm()
        self.connector._on_revoked=Mock(side_effect=OSError('synthetic failure'))
        with self.assertRaises(ConnectorError):self.connector.revoke()
        self.assertTrue(self.store.read('revocation.json')['remote_grant_cleanup_pending'])
        restored=RemoteConnector(self.connector.config,self.store,peer=self.peer,on_revoked=Mock())
        restored.connect(8766,12345)
        self.assertEqual(restored.status()['state'],'revoked')
        restored.resume_revocation_cleanup()
        self.assertIsNone(self.store.read('revocation.json'))
        restored._on_revoked.assert_called_once()

    def test_lost_revoke_response_does_not_claim_server_success_or_reconnect(self):
        self.authorize();self.connector.confirm()
        self.peer.revoke_error=ConnectorError('remote_network_unavailable')
        self.connector._on_revoked=Mock()
        with self.assertRaisesRegex(ConnectorError,'revoke_unconfirmed'):self.connector.revoke()
        self.assertEqual(self.connector.status()['code'],'remote_revoke_unconfirmed')
        self.assertIsNotNone(self.store.read('credentials.bin',protected=True))
        before=len(self.peer.calls)
        self.connector.connect(8766,12345)
        self.assertEqual(len(self.peer.calls),before)
        self.assertIsNone(self.connector.prepare_access())

    def test_periodic_connect_preserves_pending_recovery_confirmation(self):
        self.authorize(); self.peer.complete_error=ConnectorError('remote_network_unavailable')
        with self.assertRaises(ConnectorError): self.connector.confirm()
        self.peer.match={'device_id':'device-1','generation':1,'credential_revision':1,'recoverable':True}
        self.peer.complete_error=None;self.peer.complete_revision=2
        self.authorize()
        for _ in range(5):
            self.clock[0]+=120
            self.connector.connect(8766,12345)
            self.assertEqual(self.connector.status()['state'],'awaiting_local_confirmation')
        self.connector.confirm()
        self.assertEqual(self.store.read('credentials.bin',protected=True)['credential_revision'],2)

    def test_periodic_connect_preserves_existing_credential_authorization_stages(self):
        self.authorize();self.connector.confirm()
        self.peer.match={'device_id':'device-1','generation':1,'credential_revision':1,'recoverable':True}
        for state in ['authorizing','enrolling']:
            self.connector._state=state
            before=len(self.peer.calls)
            for _ in range(3):self.connector.connect(8766,12345)
            self.assertEqual(self.connector.status()['state'],state)
            self.assertEqual(len(self.peer.calls),before)
        self.authorize();self.peer.complete_revision=2
        for _ in range(3):self.connector.connect(8766,12345)
        self.assertEqual(self.connector.status()['state'],'awaiting_local_confirmation')
        self.connector.confirm()
        self.assertEqual(self.store.read('credentials.bin',protected=True)['credential_revision'],2)

    def test_revoke_crash_boundaries_keep_local_cleanup_recoverable(self):
        boundaries=['cleanup_write_before','cleanup_write_after','request_return','requested_clear_before',
                    'requested_clear_after','credentials_clear_before','credentials_clear_after','callback_before',
                    'callback_after','cleanup_clear_before','cleanup_clear_after']
        for boundary in boundaries:
            with self.subTest(boundary=boundary), tempfile.TemporaryDirectory() as temporary:
                store=ConnectorStore(Path(temporary).resolve(),protector=Protector(),secure_directory=lambda p:None,api=self.store.api)
                store.write('installation.json',{'installation_id':'installation-1'})
                credential={'device_id':'device-1','generation':1,'credential_revision':1,'control_token':TOKEN}
                store.write('credentials.bin',credential,protected=True)
                peer=Peer();callback=Mock()
                connector=RemoteConnector(self.connector.config,store,peer=peer,on_revoked=callback)
                write,clear,request=store.write,store.clear,peer.request
                triggered=[False]
                def crash(at):
                    if at==boundary and not triggered[0]:
                        triggered[0]=True
                        raise SystemExit('synthetic process exit')
                def write_fault(name,value,**kwargs):
                    if name=='revocation.json':crash('cleanup_write_before')
                    write(name,value,**kwargs)
                    if name=='revocation.json':crash('cleanup_write_after')
                def clear_fault(name):
                    label={'revocation_requested.json':'requested_clear','credentials.bin':'credentials_clear',
                           'revocation.json':'cleanup_clear'}.get(name)
                    if label:crash(label+'_before')
                    clear(name)
                    if label:crash(label+'_after')
                def request_fault(*args,**kwargs):
                    result=request(*args,**kwargs)
                    if args[1].endswith('/revoke'):crash('request_return')
                    return result
                def callback_fault():
                    crash('callback_before');callback();crash('callback_after')
                store.write,store.clear,peer.request=write_fault,clear_fault,request_fault
                connector._on_revoked=callback_fault
                with self.assertRaises(SystemExit):connector.revoke()
                self.assertTrue(triggered[0])
                store.write,store.clear,peer.request=write,clear,request
                unresolved=store.read('revocation_requested.json') is not None
                had_cleanup=store.read('revocation.json') is not None
                before=len(peer.calls);resumed=Mock()
                restored=RemoteConnector(connector.config,store,peer=peer,on_revoked=resumed)
                restored.resume_revocation_cleanup()
                self.assertEqual(len(peer.calls),before,'resume must not replay central revoke')
                self.assertTrue(callback.called or resumed.called,'local grant retirement must never be lost')
                if unresolved:
                    self.assertTrue(resumed.called)
                    self.assertEqual(restored.status()['code'],'remote_revoke_unconfirmed')
                    self.assertEqual(restored.status()['state'],'offline')
                elif had_cleanup:
                    self.assertTrue(resumed.called)
                    self.assertEqual(restored.status()['state'],'revoked')

if __name__=='__main__': unittest.main()
