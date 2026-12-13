"""Task comparisons use disposable profile databases and an observable host double."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import sqlite3
from threading import Barrier, Event
import unittest
from unittest.mock import patch

from control_everything.input_validation import ProfileError
from control_everything.profiles import profile_import, task_migration
from control_everything.profiles.profile import DEFAULT_CONFIG, Profile
from control_everything.workspace import task_schema
from control_everything.workspace.task_candidates import TaskCandidates
from tests.backend.test_native_progress import FakeHost, NativeFixture


class CandidateHost(FakeHost):
    def __init__(self):
        super().__init__()
        self.head = 'a' * 40
        self.trees = {}
        self.launches = {}
        self.inputs = []
        self.disabled = set()

    def candidate_base(self, directory):
        return {**self.prepare_scope(directory, 'main'), 'head': self.head}

    def create_candidate_tree(self, directory, base, slot, key):
        assert key not in self.trees
        self.trees[key] = (slot, base['head'])
        return self.prepare_scope(directory + '/' + slot, slot)

    def create_candidate(self, params):
        slot = params['worktreeId']
        assert slot not in self.launches
        self.launches[slot] = params
        if params['agent'] in self.disabled:
            return {'contractVersion': 1, 'refused': True, 'reason': 'agent_disabled'}
        return self.observe_candidate({k: v for k, v in params.items() if k not in ('prompt', 'operationId')})

    def observe_candidate(self, identity):
        launch = self.launches[identity['worktreeId']]
        if launch['sessionId'] != identity['sessionId']:
            return {}
        return {**identity, 'activity': 'idle', 'fence': 2, 'providerId': 'provider-' + identity['worktreeId']}

    def send_candidate_feedback(self, params):
        self.inputs.append(params)
        receipt = {'sessionId': params['sessionId'], 'operationId': params['operationId'],
                   'state': 'accepted', 'providerItemId': 'received'}
        self.receipts[params['operationId']] = receipt
        return receipt

    def candidate_feedback_receipt(self, params):
        return self.receipts.get(params['operationId'], {})


class CandidatesTests(NativeFixture):
    def setUp(self):
        super().setUp()
        self.host = CandidateHost()
        self.service = TaskCandidates(self.store, self.host)
        self.task = self.item['id']
        self.pair = {'expected_revision': 1, 'brief_revision': 1, 'client_token': 'compare',
                     'A': {'agent': 'claude', 'direction': 'list'}, 'B': {'agent': 'codex', 'direction': 'cards'}}
        self.edit = {'slot': 'B', 'expected_version': 2, 'text': 'Compact the cards', 'client_token': 'edit'}

    def prepare_selected(self):
        self.service.create(self.task, self.pair)
        self.service.start(self.task, 'A')
        self.service.start(self.task, 'B')
        return self.service.select(self.task, {'slot': 'B', 'expected_version': 1})

    def test_choices_share_one_frozen_head_and_feedback_targets_selected_session(self):
        first = self.service.create(self.task, self.pair)
        self.host.head = 'b' * 40
        self.assertEqual(self.service.create(self.task, self.pair), first)
        self.service.start(self.task, 'A')
        self.service.start(self.task, 'B')
        self.service.start(self.task, 'B')
        self.assertEqual(set(self.host.trees.values()), {('A', 'a' * 40), ('B', 'a' * 40)})
        self.assertIn('list', self.host.launches['A']['prompt'])
        self.assertIn('cards', self.host.launches['B']['prompt'])
        self.assertIn('Build it once', self.host.launches['A']['prompt'])
        self.service.select(self.task, {'slot': 'B', 'expected_version': 1})
        sent = self.service.feedback(self.task, self.edit)
        self.assertEqual(sent['comparison']['selected'], 'B')
        self.assertEqual(sent['comparison']['feedback'][0]['state'], 'input_accepted')
        self.assertEqual(self.host.inputs[0]['sessionId'], self.host.launches['B']['sessionId'])
        self.assertEqual(self.host.inputs[0]['text'], self.edit['text'])
        self.assertEqual(self.service.feedback(self.task, self.edit), sent)
        with self.assertRaisesRegex(ProfileError, 'item_changed'):
            self.service.feedback(self.task, {**self.edit, 'text': 'changed'})
        self.assertEqual(len(self.host.inputs), 1)
        reopened = TaskCandidates(Profile.open(str(self.root / 'profile')).store, self.host)
        self.assertEqual(reopened.get(self.task), sent)
        self.assertEqual([c['session_id'] for c in sent['comparison']['candidates']],
                         [self.host.launches[slot]['sessionId'] for slot in ('A', 'B')])
        self.assertEqual(reopened.preview_target(self.task, 'B')[2]['worktreeId'], 'B')
        with self.store.connection() as db:
            self.assertEqual(tuple(db.execute('SELECT state,revision,accepted_delivery_id FROM task_items WHERE id=?',
                                              (self.task,)).fetchone()), ('todo', 1, None))
            self.assertEqual(db.execute('SELECT count(*) FROM task_reviews').fetchone()[0], 0)

    def test_status_freezes_each_window_and_never_calls_the_host(self):
        self.prepare_selected()
        first = {**self.edit, 'text': '总结这版改动\n保留原文  '}
        second = {**first, 'client_token':'other-window'}
        self.assertEqual(self.service.feedback_status(self.task, first),
                         {'request_id':None, 'slot':'B', 'state':'not_observed'})
        self.service.feedback(self.task, first)
        self.service.feedback(self.task, second)
        self.service.select(self.task, {'slot':'A', 'expected_version':2})
        with patch.object(self.service, 'get', side_effect=AssertionError), patch.object(
                self.host, 'candidate_feedback_receipt', side_effect=AssertionError):
            for index, body in enumerate((first, second)):
                self.assertEqual(self.service.feedback_status(self.task, body),
                                 {'request_id': self.host.inputs[index]['operationId'],
                                  'slot':'B', 'state':'input_accepted'})
            for changed in ({'text':first['text'].strip()}, {'slot':'A'}, {'expected_version':3}):
                with self.assertRaisesRegex(ProfileError,'item_changed'):
                    self.service.feedback_status(self.task, {**first, **changed})
        self.assertNotEqual(*(row['operationId'] for row in self.host.inputs))
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM task_candidate_feedback').fetchone()[0], 2)
            self.assertEqual(db.execute('SELECT selected FROM task_comparisons').fetchone()[0], 'A')

    def test_start_requires_evidence_for_the_accepted_operation_and_cannot_regress(self):
        self.prepare_selected()
        self.service.feedback(self.task, self.edit)
        operation = self.host.inputs[0]['operationId']
        accepted = self.host.receipts[operation]
        for mismatch in ({'providerItemId':'unknown'}, {'sessionId':'other'}, {'operationId':'other'},
                         {'turnStarted':1}, {'state':'refused'}):
            self.host.receipts[operation] = {**accepted, 'turnStarted':True, **mismatch}
            self.assertEqual(self.service.get(self.task)['comparison']['feedback'][0]['state'], 'input_accepted')
        self.host.receipts[operation] = {**accepted, 'turnStarted':True}
        self.assertEqual(self.service.feedback_status(self.task, self.edit)['state'], 'input_accepted')
        self.assertEqual(self.service.get(self.task)['comparison']['feedback'][0]['state'], 'turn_started')
        self.service._receipt(self.host.inputs[0], accepted)
        self.assertEqual(self.service.feedback_status(self.task, self.edit)['state'], 'turn_started')
        self.assertEqual(len(self.host.inputs), 1)

    def test_status_http_is_local_post_only_without_delivery_side_effects(self):
        from http.client import HTTPConnection
        from threading import Thread
        from types import SimpleNamespace
        from control_everything.http.gateway import HOST, PanelHandler, PanelServer
        self.prepare_selected()
        server = PanelServer((HOST, 0), PanelHandler)
        server.profile = self.profile
        server.workspace = SimpleNamespace(task_candidates=self.service)
        server.expected_host = f'{HOST}:{server.server_port}'
        server.origin = server.local_origin = 'http://' + server.expected_host
        server.csrf_token = 'temporary-client'
        thread = Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        def request(body, status, extra=None, method='POST'):
            with closing(HTTPConnection(HOST, server.server_port, timeout=5)) as conn:
                conn.request(method, f'/api/workspace/tasks/{self.task}/candidates/feedback/status',
                             json.dumps(body) if method == 'POST' else None,
                             {'Origin':server.origin, 'Content-Type':'application/json', 'X-Session-Client':'panel',
                              'X-Session-CSRF':server.csrf_token, **(extra or {})})
                response = conn.getresponse()
                data = json.loads(response.read())
                self.assertEqual(response.status, status, data)
                return data
        request(self.edit, 405, method='GET')
        request(self.edit, 403, {'X-Session-CSRF':'wrong'})
        request(self.edit, 403, {'X-CE-Proxy-Token':'remote'})
        self.assertEqual(request(self.edit, 200), {'request_id':None, 'slot':'B','state':'not_observed'})
        self.assertEqual(self.host.inputs, [])
        self.service.feedback(self.task, self.edit)
        request({**self.edit,'text':'a different message'}, 409)
        self.assertEqual(request(self.edit, 200),
                         {'request_id':self.host.inputs[0]['operationId'], 'slot':'B','state':'input_accepted'})
        self.assertEqual(len(self.host.inputs), 1)

    def test_disabled_agent_leaves_sibling_available(self):
        self.host.disabled.add('claude')
        self.service.create(self.task, self.pair)
        self.service.start(self.task, 'A')
        changed = self.service.start(self.task, 'B')['comparison']['candidates']
        self.assertEqual([(row['state'], row['detail']) for row in changed],
                         [('failed', 'agent_disabled'), ('running', 'idle')])
        self.assertEqual(self.service.preview_target(self.task, 'B')[2]['worktreeId'], 'B')
        with self.assertRaisesRegex(ProfileError, 'preview_unavailable'):
            self.service.preview_target(self.task, 'A')

    def test_uncertain_launch_never_dispatches_twice_and_other_candidate_runs(self):
        self.service.create(self.task, self.pair)
        with patch.object(self.host, 'create_candidate', side_effect=TimeoutError) as call:
            self.assertEqual(self.service.start(self.task, 'A')['comparison']['candidates'][0]['state'], 'unknown')
            self.service.start(self.task, 'A')
            self.assertEqual(call.call_count, 1)
        self.assertEqual(self.service.start(self.task, 'B')['comparison']['candidates'][1]['state'], 'running')

    def test_stale_feedback_and_preference_rejected_before_any_send(self):
        self.prepare_selected()
        with self.assertRaisesRegex(ProfileError, 'item_changed'):
            self.service.select(self.task, {'slot': 'A', 'expected_version': 1})
        for body in ({**self.edit, 'slot': 'A'}, {**self.edit, 'expected_version': 1}):
            with self.assertRaisesRegex(ProfileError, 'item_changed'):
                self.service.feedback(self.task, body)
        self.assertEqual(self.host.inputs, [])

    def test_two_chats_using_same_agent_are_not_interchangeable(self):
        self.pair['A']['agent'] = 'codex'
        self.prepare_selected()
        first = self.service.get(self.task)['comparison']['candidates']
        self.assertNotEqual(first[0]['session_id'], first[1]['session_id'])
        observe = self.host.observe_candidate

        def wrong_slot(identity):
            reply = observe(identity)
            if identity['worktreeId'] == 'B':
                reply['sessionId'] = first[0]['session_id']
            return reply

        with patch.object(self.host, 'observe_candidate', side_effect=wrong_slot):
            rows = self.service.get(self.task)['comparison']['candidates']
            self.assertEqual([r['can_send'] for r in rows], [True, False])
            self.assertEqual(rows[1]['state'], 'running')
            with self.assertRaisesRegex(ProfileError, 'binding_changed'):
                self.service.feedback(self.task, self.edit)
        self.assertEqual(self.host.inputs, [])

    def test_preview_and_feedback_check_project_binding_after_move(self):
        self.prepare_selected()
        with self.store.connection() as db:
            db.execute('UPDATE project_directories SET path=? WHERE project_id=?', ('changed', self.project['id']))
        for operation in (lambda: self.service.preview_target(self.task, 'B'),
                          lambda: self.service.feedback(self.task, self.edit)):
            with self.assertRaisesRegex(ProfileError, 'project_directory_mismatch'):
                operation()
        self.assertEqual(self.host.inputs, [])

    def test_concurrent_start_can_finish_b_while_a_is_creating(self):
        self.service.create(self.task, self.pair)
        waiting, release = Event(), Event()
        create = self.host.create_candidate
        def delayed(params):
            if params['worktreeId'] == 'A':
                waiting.set()
                if not release.wait(8):
                    raise TimeoutError
            return create(params)
        with patch.object(self.host, 'create_candidate', side_effect=delayed), ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.service.start, self.task, 'A')
            try:
                self.assertTrue(waiting.wait(3))
                second = pool.submit(self.service.start, self.task, 'B').result(5)
                self.assertEqual([r['state'] for r in second['comparison']['candidates']], ['starting', 'running'])
                self.assertEqual(self.service.start(self.task, 'A')['comparison']['candidates'][0]['state'], 'starting')
            finally:
                release.set()
            self.assertEqual(first.result(5)['comparison']['candidates'][0]['state'], 'running')
        self.assertEqual(set(self.host.launches), {'A', 'B'})

    def test_concurrent_duplicate_feedback_is_sent_once(self):
        self.prepare_selected()
        ready = Barrier(2)
        def edit():
            ready.wait(3)
            return self.service.feedback(self.task, self.edit)
        with ThreadPoolExecutor(2) as pool:
            results = [pool.submit(edit) for _ in range(2)]
            for result in results:
                self.assertEqual(len(result.result(8)['comparison']['feedback']), 1)
        self.assertEqual(len(self.host.inputs), 1)

    def test_read_recovers_receipt_without_resending_or_accepting_another_sessions_receipt(self):
        self.prepare_selected()
        send = self.host.send_candidate_feedback
        def uncertain(params):
            send(params)
            raise TimeoutError
        with patch.object(self.host, 'send_candidate_feedback', side_effect=uncertain), patch.object(
                self.host, 'candidate_feedback_receipt', return_value={}):
            result = self.service.feedback(self.task, self.edit)['comparison']['feedback'][0]
        self.assertEqual(result['state'], 'unknown')
        receipt = self.host.receipts[result['request_id']]
        for wrong in ({**receipt, 'sessionId': self.host.launches['A']['sessionId']},
                      {**receipt, 'operationId': 'unrelated'}):
            with patch.object(self.host, 'candidate_feedback_receipt', return_value=wrong):
                self.assertEqual(self.service.get(self.task)['comparison']['feedback'][0]['state'], 'unknown')
        with patch.object(self.host, 'candidate_feedback_receipt', return_value={**receipt, 'state': 'pending'}):
            self.assertEqual(self.service.get(self.task)['comparison']['feedback'][0]['state'], 'sending')
        self.assertEqual(self.service.get(self.task)['comparison']['feedback'][0]['state'], 'input_accepted')
        self.assertEqual(len(self.host.inputs), 1)

    def test_switch_during_feedback_observation_cannot_retarget(self):
        self.prepare_selected()
        waiting, release = Event(), Event()
        real = self.host.observe_candidate
        def delayed(binding):
            if not waiting.is_set():
                waiting.set()
                if not release.wait(5):
                    raise TimeoutError
            return real(binding)
        with patch.object(self.host, 'observe_candidate', side_effect=delayed), ThreadPoolExecutor(1) as pool:
            sending = pool.submit(self.service.feedback, self.task, self.edit)
            try:
                self.assertTrue(waiting.wait(3))
                self.service.select(self.task, {'expected_version': 2, 'slot': 'A'})
            finally:
                release.set()
            with self.assertRaisesRegex(ProfileError, 'item_changed'):
                sending.result(5)
        self.assertEqual(self.host.inputs, [])

    def test_schema18_migration_backs_up_existing_items(self):
        root = self.root / 'existing'
        root.mkdir()
        (root / 'profile.json').write_text(json.dumps(DEFAULT_CONFIG), encoding='utf-8')
        with closing(sqlite3.connect(root / 'workspace-state.sqlite3')) as db:
            task_schema.install_schema16(db, fresh=True)
            task_schema.install_schema17(db)
            task_schema.install_schema18(db)
            db.execute("INSERT INTO projects VALUES('p','project',0,'then','then',0)")
            item = task_schema.mapped_item('task', {'id': 'before', 'title': 'prior task', 'project_id': 'p',
                      'provider_id': None, 'session_key': None, 'source': 'fixture', 'state': 'todo', 'created_at': 'then', 'updated_at': 'then'}, 1)
            task_schema.insert_item(db, item)
            before = task_schema.table_facts(db, 18)
            db.commit()
        result = task_migration.migrate_tasks(str(root))
        self.assertEqual(profile_import.validate_backup(result['backup'])['schema_version'], 18)
        with Profile.open(str(root)).store.connection() as db:
            self.assertEqual(task_schema.table_facts(db, 18), before)
            self.assertEqual(db.execute('SELECT count(*) FROM task_comparisons').fetchone()[0], 0)
            task_schema.validate_schema(db, 19)
