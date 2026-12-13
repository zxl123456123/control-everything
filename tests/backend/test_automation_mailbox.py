"""Durable transport only: messages survive retries without granting task authority."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from control_everything.integrations.remote_hub.automation_mailbox import AutomationMailbox
from control_everything.integrations.remote_hub.identity import HubError
from control_everything.integrations.remote_hub.store import RemoteHubStore
from control_everything.integrations.remote_hub import store as hub_store
from .test_remote_hub_support import A, B, bind, complete, recovery, service


# Historical v3 DDL from f8515195, before mailbox tables existed.
V3_TABLES = {'identities': 'CREATE TABLE identities(issuer TEXT NOT NULL, sub TEXT NOT NULL, account_id TEXT NOT NULL,\n'
               '        created_at REAL, PRIMARY KEY(issuer,sub))',
 'members': 'CREATE TABLE members(account_id TEXT PRIMARY KEY, status TEXT NOT NULL, last_logout_at REAL)',
 'invites': 'CREATE TABLE invites(token_hash TEXT PRIMARY KEY, expires REAL NOT NULL, consumed_by TEXT)',
 'devices': 'CREATE TABLE devices(device_id TEXT PRIMARY KEY, account_id TEXT NOT NULL,\n'
            '        installation_id TEXT NOT NULL, key_fingerprint TEXT NOT NULL,\n'
            '        public_key TEXT NOT NULL, name TEXT NOT NULL, generation INTEGER NOT NULL,\n'
            '        state TEXT NOT NULL, http_port INTEGER UNIQUE, ws_port INTEGER UNIQUE,\n'
            '        control_token_hash TEXT, credential_revision INTEGER NOT NULL DEFAULT 0,\n'
            '        proxy_secret TEXT NOT NULL, last_heartbeat REAL, cleanup_error TEXT,\n'
            '        created_at REAL, os_name TEXT, os_version TEXT, app_version TEXT)',
 'enrollments': 'CREATE TABLE enrollments(challenge_id TEXT PRIMARY KEY, account_id TEXT NOT NULL,\n'
                '        installation_id TEXT NOT NULL, public_key TEXT NOT NULL,\n'
                '        key_fingerprint TEXT NOT NULL, name TEXT NOT NULL, payload BLOB NOT NULL,\n'
                '        expires REAL NOT NULL, operation TEXT NOT NULL, expected_credential_revision '
                'INTEGER,\n'
                '        device_id TEXT, generation INTEGER, consumed INTEGER NOT NULL DEFAULT 0)',
 'browser_sessions': 'CREATE TABLE browser_sessions(session_hash TEXT PRIMARY KEY,\n'
                     '        account_id TEXT NOT NULL, sid TEXT NOT NULL, csrf TEXT NOT NULL,\n'
                     '        expires REAL NOT NULL, invalidated INTEGER NOT NULL DEFAULT 0)',
 'contexts': 'CREATE TABLE contexts(context_id TEXT PRIMARY KEY, session_hash TEXT NOT NULL,\n'
             '        device_id TEXT NOT NULL, generation INTEGER NOT NULL, scope TEXT NOT NULL)'}
V3_INDEXES = ('CREATE INDEX identities_account ON identities(account_id)',
 "CREATE UNIQUE INDEX owner_active ON devices(account_id) WHERE state!='revoked'")


class AutomationMailboxTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'hub.db'
        self.hub = service(self.path)
        self.now = [1000]
        self.hub.store.clock = lambda: self.now[0]
        self.device = bind(self.hub)
        self.mailbox = AutomationMailbox(self.hub.store)
        self.token = self.device['control_token']
        self.payload = {'kind': 'decision', 'task_id': 'task-a', 'decision_id': 'decision-a'}

    def receive(self, event_id='event-a', payload=None):
        return self.mailbox.receive(self.device['device_id'], self.device['generation'],
                                    'feishu:test-app', event_id, self.payload if payload is None else payload)

    def selection(self, message, event_id='event-a'):
        return {'device_id': self.device['device_id'], 'generation': self.device['generation'],
                'credential_revision': self.device['credential_revision'],
                'expected_message_id': message['id'], 'event_id': event_id}

    def inbox_rows(self):
        with self.hub.store.transaction() as db:
            return {row['id']: dict(row) for row in db.execute('SELECT * FROM automation_inbox')}

    def assert_waiting(self, selection):
        before = self.inbox_rows()
        self.assertIsNone(self.mailbox.claim_selected(self.token, **selection))
        self.assertEqual(self.inbox_rows(), before)

    def test_selected_waits_for_another_task_even_after_its_lease_expires(self):
        other = bind(self.hub, identity=B)
        self.mailbox.receive(other['device_id'], other['generation'], 'feishu:test-app', 'foreign', self.payload)
        self.now[0] += 1
        first = self.receive('other', {'task_id': 'task-b'})
        self.now[0] += 1
        target = self.selection(self.receive())
        self.now[0] += 1
        self.receive('later')
        self.assert_waiting(target)
        lease = self.mailbox.claim(self.token)
        self.assertEqual(lease['id'], first['id'])
        self.assert_waiting(target)
        self.now[0] = lease['lease_expires_at']
        self.assert_waiting(target)
        renewed = self.mailbox.claim(self.token)
        self.mailbox.acknowledge(self.token, first['id'], renewed['lease_id'])
        before = self.inbox_rows()
        claimed = self.mailbox.claim_selected(self.token, **target)
        self.assertEqual(claimed['id'], target['expected_message_id'])
        after = self.inbox_rows()
        self.assertEqual([key for key in before if before[key] != after[key]], [claimed['id']])

    def test_selected_rechecks_inspected_head_when_normal_consumer_claims_then_finishes(self):
        for outcome in ('acknowledge', 'reject'):
            with self.subTest(outcome=outcome):
                # Both messages have the same timestamp. Only the lower ID is eligible.
                pair = [self.selection(self.receive(event), event) for event in (outcome, outcome + '-next')]
                head, next_up = sorted(pair, key=lambda item: item['expected_message_id'])
                self.assert_waiting(next_up)
                normal = self.mailbox.claim(self.token)
                self.assertEqual(normal['id'], head['expected_message_id'])
                self.assert_waiting(head)
                self.assert_waiting(next_up)
                if outcome == 'acknowledge':
                    self.mailbox.acknowledge(self.token, normal['id'], normal['lease_id'])
                else:
                    self.mailbox.reject(self.token, normal['id'], normal['lease_id'], 'remote_mailbox_conflict')
                self.assert_waiting(head)
                claimed = self.mailbox.claim_selected(self.token, **next_up)
                self.assertEqual(claimed['id'], next_up['expected_message_id'])
                self.mailbox.acknowledge(self.token, claimed['id'], claimed['lease_id'])

    def test_selected_expiry_rechecks_event_and_old_ack_cannot_confirm_new_lease(self):
        target = self.selection(self.receive())
        old = self.mailbox.claim_selected(self.token, **target)
        self.assertEqual(old['lease_expires_at'], self.now[0] + 30)
        self.assert_waiting(target)
        self.now[0] = old['lease_expires_at']
        self.assert_waiting(dict(target, event_id='other'))
        self.assert_waiting(dict(target, expected_message_id='other'))
        current = self.mailbox.claim_selected(self.token, **target)
        self.assertEqual(current['id'], old['id'])
        self.assertNotEqual(current['lease_id'], old['lease_id'])
        before = self.inbox_rows()
        with self.assertRaises(HubError) as denied:
            self.mailbox.acknowledge(self.token, old['id'], old['lease_id'])
        self.assertEqual(denied.exception.code, 'mailbox_lease_changed')
        self.assertEqual(self.inbox_rows(), before)
        self.mailbox.acknowledge(self.token, current['id'], current['lease_id'])
        self.assert_waiting(target)

    def test_selected_credential_rotation_allows_only_the_new_binding_to_reclaim(self):
        target = self.selection(self.receive())
        old = self.mailbox.claim_selected(self.token, **target)
        rotated = complete(self.hub, A, recovery(self.hub, self.device))
        token = rotated['control_token']
        updated = dict(target, credential_revision=rotated['credential_revision'])
        before = self.inbox_rows()
        with self.assertRaises(HubError) as invalid:
            self.mailbox.claim_selected(self.token, **updated)
        self.assertEqual(invalid.exception.code, 'invalid_control_token')
        with self.assertRaises(HubError) as stale:
            self.mailbox.claim_selected(token, **target)
        self.assertEqual(stale.exception.code, 'mailbox_binding_changed')
        self.assertEqual(self.inbox_rows(), before)
        current = self.mailbox.claim_selected(token, **updated)
        self.assertNotEqual(current['lease_id'], old['lease_id'])
        before = self.inbox_rows()
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(token, old['id'], old['lease_id'])
        self.assertEqual(self.inbox_rows(), before)
        self.mailbox.acknowledge(token, current['id'], current['lease_id'])

    def test_selected_new_generation_cannot_lease_or_be_blocked_by_the_old_queue(self):
        old = self.selection(self.receive())
        before = self.inbox_rows()
        with self.hub.store.transaction() as db:
            db.execute('UPDATE devices SET generation=generation+1 WHERE device_id=?', (self.device['device_id'],))
        self.device['generation'] += 1
        with self.assertRaises(HubError) as stale:
            self.mailbox.claim_selected(self.token, **old)
        self.assertEqual(stale.exception.code, 'mailbox_binding_changed')
        self.assert_waiting(dict(old, generation=self.device['generation']))
        self.now[0] += 1
        target = self.selection(self.receive('current'), 'current')
        current = self.mailbox.claim_selected(self.token, **target)
        self.assertEqual(current['id'], target['expected_message_id'])
        after = self.inbox_rows()
        after.pop(current['id'])
        self.assertEqual(after, before)

    def test_receive_survives_reopen_and_equivalent_json_does_not_duplicate(self):
        first = self.receive()
        self.mailbox = AutomationMailbox(RemoteHubStore(self.path))
        second = self.receive(payload=dict(reversed(list(self.payload.items()))))
        self.assertEqual(second, first)
        self.assertEqual(first['state'], 'pending')
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM automation_inbox').fetchone()[0], 1)

    def test_offline_receive_duplicate_claim_and_ack_survive_restart(self):
        self.hub.store.update_online(self.hub.store.authenticate_control(self.token), self.token, False)
        first = self.receive()
        self.assertEqual(self.receive(), first)
        mailbox = AutomationMailbox(RemoteHubStore(self.path, clock=lambda: self.now[0]))
        claimed = mailbox.claim(self.token)
        self.assertEqual((claimed['id'], claimed['payload']), (first['id'], self.payload))
        self.assertIsNone(mailbox.claim(self.token))
        self.assertEqual(mailbox.acknowledge(self.token, first['id'], claimed['lease_id']),
                         {'id': first['id'], 'state': 'acknowledged'})
        reopened = AutomationMailbox(RemoteHubStore(self.path, clock=lambda: self.now[0]))
        self.assertEqual(reopened.acknowledge(self.token, first['id'], claimed['lease_id']),
                         {'id': first['id'], 'state': 'acknowledged'})
        self.assertIsNone(reopened.claim(self.token))
        self.assertEqual(self.receive()['state'], 'acknowledged')

    def test_duplicate_id_with_changed_content_or_destination_is_rejected(self):
        first = self.receive()
        with self.assertRaises(HubError) as changed:
            self.receive(payload={**self.payload, 'task_id': 'other-task'})
        self.assertEqual(changed.exception.code, 'mailbox_event_conflict')
        other = bind(self.hub, identity=B)
        with self.assertRaises(HubError):
            self.mailbox.receive(other['device_id'], other['generation'], 'feishu:test-app', 'event-a', self.payload)
        self.assertEqual(self.mailbox.claim(self.token)['id'], first['id'])
        self.assertIsNone(self.mailbox.claim(other['control_token']))

    def test_concurrent_delivery_and_claim_have_one_winner(self):
        with ThreadPoolExecutor(4) as workers:
            received = list(workers.map(lambda _: self.receive(), range(8)))
        self.assertEqual(len({item['id'] for item in received}), 1)
        with ThreadPoolExecutor(4) as workers:
            claimed = list(workers.map(lambda _: self.mailbox.claim(self.token), range(4)))
        self.assertEqual(sum(item is not None for item in claimed), 1)

    def test_expired_lease_replays_same_message_and_rejects_old_ack(self):
        message = self.receive()
        old = self.mailbox.claim(self.token)
        self.now[0] = old['lease_expires_at'] + 1
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(self.token, message['id'], old['lease_id'])
        current = self.mailbox.claim(self.token)
        self.assertEqual(current['id'], old['id'])
        self.assertNotEqual(current['lease_id'], old['lease_id'])
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(self.token, message['id'], old['lease_id'])
        self.mailbox.acknowledge(self.token, message['id'], current['lease_id'])

    def test_revocation_and_disabled_members_block_read_and_ack(self):
        message = self.receive()
        claim = self.mailbox.claim(self.token)
        self.hub.store.set_member(A, 'disabled')
        with self.assertRaises(HubError):
            self.mailbox.claim(self.token)
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(self.token, message['id'], claim['lease_id'])
        self.hub.store.set_member(A)
        self.hub.store.mark_revoking(self.device['device_id'])
        reopened = AutomationMailbox(RemoteHubStore(self.path))
        with self.assertRaises(HubError) as denied:
            reopened.claim(self.token)
        self.assertEqual(denied.exception.code, 'invalid_control_token')
        with self.assertRaises(HubError):
            self.receive('event-b')

    def test_rotated_credential_invalidates_lease_and_can_reclaim(self):
        self.receive()
        old = self.mailbox.claim(self.token)
        rotated = complete(self.hub, A, recovery(self.hub, self.device))['control_token']
        with self.assertRaises(HubError):
            self.mailbox.claim(self.token)
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(rotated, old['id'], old['lease_id'])
        new = self.mailbox.claim(rotated)
        self.assertEqual(new['id'], old['id'])
        self.assertNotEqual(new['lease_id'], old['lease_id'])

    def test_wrong_generation_and_oversized_payload_are_rejected(self):
        with self.assertRaises(HubError):
            self.mailbox.receive(self.device['device_id'], self.device['generation'] + 1,
                                  'feishu:test-app', 'event-a', self.payload)
        for payload in ({'text': 'a' * 65537}, {'value': float('nan')}, ['not-an-envelope']):
            with self.subTest(payload_type=type(payload).__name__), self.assertRaises(HubError):
                self.receive(payload=payload)
        self.assertIsNone(self.mailbox.claim(self.token))

    def test_foreign_device_cannot_ack_even_with_message_and_lease_ids(self):
        self.receive()
        claimed = self.mailbox.claim(self.token)
        foreign = bind(self.hub, identity=B)
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(foreign['control_token'], claimed['id'], claimed['lease_id'])
        self.assertEqual(self.receive()['state'], 'pending')

    def test_new_device_generation_cannot_claim_or_ack_old_messages(self):
        self.receive()
        claimed = self.mailbox.claim(self.token)
        with self.hub.store.transaction() as db:
            db.execute('UPDATE devices SET generation=generation+1 WHERE device_id=?', (self.device['device_id'],))
        self.assertIsNone(self.mailbox.claim(self.token))
        with self.assertRaises(HubError):
            self.mailbox.acknowledge(self.token, claimed['id'], claimed['lease_id'])

    def test_storage_failure_is_not_reported_as_received(self):
        with self.hub.store.transaction() as db:
            db.execute("CREATE TRIGGER reject_inbox BEFORE INSERT ON automation_inbox "
                       "BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.receive()
        with self.hub.store.transaction() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM automation_inbox').fetchone()[0], 0)
            db.execute('DROP TRIGGER reject_inbox')
        self.assertEqual(self.receive()['state'], 'pending')

    def historical_v3(self):
        with self.hub.store.transaction() as source:
            rows = {table: list(source.execute(f'SELECT * FROM {table}')) for table in V3_TABLES}
        self.path = self.path.with_name('historical-v3.db')
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('CREATE TABLE schema_version(version INTEGER NOT NULL)')
            db.execute('INSERT INTO schema_version VALUES(3)')
            for table, ddl in V3_TABLES.items():
                db.execute(ddl)
                for row in rows[table]:
                    db.execute(f'INSERT INTO {table} VALUES({",".join("?" for _ in row)})', tuple(row))
            for ddl in V3_INDEXES:
                db.execute(ddl)
            db.commit()
        return self.database_snapshot(self.path)

    @staticmethod
    def database_snapshot(path):
        with closing(sqlite3.connect(path)) as db:
            return tuple(db.iterdump())

    def test_v3_migration_preserves_devices_and_pre_migration_backup(self):
        snapshot = self.historical_v3()
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            before = [dict(row) for row in db.execute('SELECT * FROM devices')]
        migrated = RemoteHubStore(self.path)
        backup = Path(str(self.path) + hub_store.MAILBOX_BACKUP_SUFFIX)
        backup_bytes = backup.read_bytes()
        self.assertEqual(self.database_snapshot(backup), snapshot)
        with closing(sqlite3.connect(backup)) as db:
            db.row_factory = sqlite3.Row
            self.assertEqual(db.execute('SELECT version FROM schema_version').fetchone()[0], 3)
            self.assertEqual([dict(row) for row in db.execute('SELECT * FROM devices')], before)
            self.assertIsNone(db.execute("SELECT name FROM sqlite_master WHERE name='automation_inbox'").fetchone())
        with migrated.transaction() as db:
            self.assertEqual(db.execute('SELECT version FROM schema_version').fetchone()[0], 9)
            self.assertEqual([dict(row) for row in db.execute('SELECT * FROM devices')], before)
        AutomationMailbox(migrated).receive(self.device['device_id'], self.device['generation'],
                                            'feishu:test-app', 'event-a', self.payload)
        RemoteHubStore(self.path)
        self.assertEqual(backup.read_bytes(), backup_bytes)
        # The backup is a usable old-schema restore source, not just an existing file.
        restored_path = self.path.with_name('restored.db')
        restored_path.write_bytes(backup_bytes)
        restored = RemoteHubStore(restored_path)
        self.assertEqual(restored.authenticate_control(self.token)['device_id'], self.device['device_id'])

    def test_migration_failure_rolls_back_schema_and_keeps_backup(self):
        snapshot = self.historical_v3()
        with patch.object(hub_store, '_INDEXES', (*hub_store._INDEXES[:2], 'INVALID INDEX SQL')):
            with self.assertRaises(sqlite3.OperationalError):
                RemoteHubStore(self.path)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT version FROM schema_version').fetchone()[0], 3)
            self.assertIsNone(db.execute("SELECT name FROM sqlite_master WHERE name='automation_inbox'").fetchone())
        self.assertEqual(self.database_snapshot(self.path), snapshot)
        self.assertEqual(self.database_snapshot(Path(str(self.path) + hub_store.MAILBOX_BACKUP_SUFFIX)), snapshot)
        migrated = RemoteHubStore(self.path)
        self.assertEqual(migrated.authenticate_control(self.token)['device_id'], self.device['device_id'])

    def test_dead_letter_skips_a_conflict_and_batch_claim_returns_the_rest(self):
        first = self.receive('event-a')
        second = self.receive('event-b', {'kind': 'later'})
        claimed = self.mailbox.claim(self.token, limit=2)
        leases = {item['id']: item['lease_id'] for item in claimed}
        self.assertEqual(list(leases), sorted([first['id'], second['id']]))
        self.assertEqual(self.mailbox.reject(self.token, first['id'], leases[first['id']], 'remote_mailbox_conflict'),
                         {'id': first['id'], 'state': 'dead_lettered'})
        self.assertEqual(self.mailbox.reject(self.token, first['id'], leases[first['id']], 'remote_mailbox_conflict')['state'],
                         'dead_lettered')
        self.mailbox.acknowledge(self.token, second['id'], leases[second['id']])
        self.assertIsNone(self.mailbox.claim(self.token))
        with self.hub.store.transaction() as db:
            reason = db.execute('SELECT dead_letter_reason FROM automation_inbox WHERE id=?', (first['id'],)).fetchone()[0]
        self.assertEqual(reason, 'remote_mailbox_conflict')

    def test_concurrent_batch_claims_partition_the_same_timestamp(self):
        ids = {self.receive(f'event-{index}')['id'] for index in range(8)}
        with ThreadPoolExecutor(4) as workers:
            batches = list(workers.map(lambda _: self.mailbox.claim(self.token, limit=3), range(4)))
        received = [item['id'] for batch in batches for item in batch]
        self.assertCountEqual(received, ids)
        self.assertEqual(sorted(len(batch) for batch in batches), [0, 2, 3, 3])
