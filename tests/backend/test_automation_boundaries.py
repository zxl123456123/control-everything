"""Protect automation ownership while keeping the manual and legacy workflows usable."""

import json
import unittest

from control_everything.input_validation import ProfileError
from control_everything.workspace import agent_runs, dispatch
from control_everything.workspace.automation_boundaries import automation_control_state, public_result
from control_everything.workspace.automation_flow import AutomationQueue
from control_everything.workspace.store import WorkspaceError
from . import test_automation_queue as queue_fixture, test_dispatch, test_native_progress


def brief(revision=0):
    return dict(expected_revision=revision, request_text='updated request', acceptance_text='verify',
                constraints_text='', references=['doc'], execution_directory_id=None)


class AutomationBoundaries(queue_fixture.AutomationQueueFixture):
    def setUp(self):
        super().setUp()
        self.store = self.profile.store
        self.id = self.item['id']
        self.queue = AutomationQueue(self.store)
        self.lease = self.queue.acquire()

    def freeze(self):
        flow = self.queue.claim(self.lease, self.event['id'])['flow']
        with self.store.connection() as c:
            c.execute("""INSERT INTO task_deliveries(id,task_id,native_run_id,source,source_key,summary,
                material_json,created_at) VALUES('result',?,NULL,'automation_verify','verified','Visible',?,'now')""",
                      (self.id, json.dumps({'flow_id': flow['id'], 'request': {'_decision': 'private-card'},
                                            'receipt': {'exit_code': 0, 'argv': ['private-command']}})))
            c.execute("""UPDATE task_items SET state='review',current_delivery_id='result',
                         assigned_agent_id='agent' WHERE id=?""", (self.id,))
            c.execute("""UPDATE automation_flows SET status='awaiting_acceptance',phase='acceptance',
                attention_json=? WHERE id=?""", (json.dumps({'delivery_id': 'result'}), flow['id']))
            self.assertEqual(automation_control_state(c, self.id)['delivery_id'], 'result')

    def test_old_review_and_both_update_paths_cannot_advance_a_frozen_delivery(self):
        self.freeze()
        old = self.store.get_item(self.id)
        with self.assertRaisesRegex(ProfileError, 'automation_managed_item') as caught:
            self.service.save_review(dict(task_id=self.id, expected_revision=old['revision'], confirmed=True,
                                         verdict='approved', reason='Manual attempt'))
        self.assertEqual(caught.exception.status, 409)
        self.assertIn('任务流水线', caught.exception.message)
        legacy = {key: old[key] for key in ('title', 'session_key', 'project_id', 'provider_id', 'state')}
        for status in ('awaiting_acceptance', 'waiting_external', 'running'):
            if status != 'awaiting_acceptance':
                with self.store.connection() as c:
                    c.execute("UPDATE automation_flows SET phase='integration',status=?", (status,))
            for change in ({'focus': 1}, {'priority': 2}, {'state': 'done'}, {'title': 'new title'}):
                with self.subTest(status=status, change=change), self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
                    self.store.save_item(change, item_id=self.id, expected_revision=old['revision'])
            with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
                self.store.save_task(dict(legacy, state='done'), task_id=old['origin_id'])
            with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
                self.service.save_task_brief(self.id, brief())
            self.assertEqual(self.store.save_item({'title': old['title']}, item_id=self.id,
                                                  expected_revision=old['revision']), old)
        self.assertEqual(self.service.page_reviews(task_id=self.id)['total'], 0)
        self.assertEqual(self.service.get_task_brief(self.id)['brief']['revision'], 0)
        with self.store.connection() as c:
            c.execute("UPDATE automation_flows SET status='completed'")
        changed = self.store.save_item({'title': 'new title'}, item_id=self.id, expected_revision=old['revision'])
        self.assertEqual(changed['revision'], old['revision'] + 1)

    def test_original_material_is_preserved_but_not_exposed_by_readers_or_replay(self):
        self.freeze()
        with self.store.connection() as c:
            c.execute("""INSERT INTO task_reviews(id,task_id,delivery_id,verdict,reason,created_at,
                reviewer,evidence_json,client_token,request_hash) VALUES('review',?,'result','approved',
                'Visible reason','now','private-reviewer',?,'private-token','private-hash')""",
                (self.id, json.dumps({'flow_id': 'visible', '_decision': {'grant_ref': 'private-grant'},
                                      'acceptance_card': 'private-card', 'output_dir': 'private-directory'})))
            raw = dict(c.execute('SELECT * FROM task_reviews').fetchone())
            self.assertIn('private-grant', raw['evidence_json'])
        for value in (self.service.agent_task_detail(self.id), self.service.get_agent_task('agent', self.id),
                      self.service.page_reviews(task_id=self.id),
                      public_result({'review': raw, 'flow': {'id': 'f', 'attention': 'private-grant'},
                                     'step': {'request': 'private-request'}, 'replayed': True,
                                     'integration_target': {'client_token': 'private-token'}})):
            self.assertNotIn('private-', json.dumps(value))
            self.assertIn('Visible reason', json.dumps(value))
        for local in (True, False):
            result = self.service.native_progress.get(self.id, execution_allowed=local)
            self.assertEqual(result['current_delivery']['material']['receipt'], {'exit_code': 0})
            self.assertNotIn('private-', json.dumps(result))
        self.assertNotIn('private-', json.dumps(public_result(dict(self.event, payload='private-content'))))
        with self.store.connection() as c:
            self.assertEqual(dict(c.execute('SELECT * FROM task_reviews').fetchone()), raw)

    def test_planning_allows_requirement_edits_but_not_skipping_to_done(self):
        self.queue.claim(self.lease, self.event['id'])
        with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
            self.store.save_item({'state': 'done'}, item_id=self.id, expected_revision=1)
        self.assertEqual(self.service.save_task_brief(self.id, brief())['brief']['revision'], 1)
        changed = self.store.save_item({'title': 'revised'}, item_id=self.id, expected_revision=1)
        self.assertEqual(changed['title'], 'revised')
        with self.assertRaisesRegex(RuntimeError, 'rollback'):
            with self.store.connection() as c:
                c.execute('BEGIN IMMEDIATE')
                dispatch.save_brief_in_connection(c, self.id, brief(1))
                raise RuntimeError('rollback')
        self.assertEqual(self.service.get_task_brief(self.id)['brief']['revision'], 1)

    def test_native_and_external_claim_cannot_overlap_the_automation(self):
        self.queue.claim(self.lease, self.event['id'])
        with self.store.connection() as c:
            c.execute("UPDATE task_items SET assigned_agent_id='agent' WHERE id=?", (self.id,))
        with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
            self.service.native_progress.reserve_start(self.id, self.body)
        with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
            self.service.native_progress.adopt(self.id, dict(session_id='test', worktree_id='test',
                                                            client_token='adopt', expected_revision=1))
        with self.assertRaisesRegex(WorkspaceError, 'run_conflict'):
            self.service.claim_agent_task('agent', self.id, 1)

    def test_retiring_a_legacy_run_keeps_the_frozen_task_and_review_intact(self):
        self.freeze()
        old = self.store.get_item(self.id)
        with self.store.connection() as c:
            c.execute("""INSERT INTO agent_runs(id,task_id,agent_id,status,started_at,heartbeat_at,
                summary,evidence_json) VALUES('old',?,'agent','running','now','now','','[]')""", (self.id,))
        with self.assertRaisesRegex(WorkspaceError, 'run_conflict'):
            agent_runs.submit_review(self.store, 'agent', self.id, old['revision'], 'other work', run_id='old')
        result = agent_runs.cancel_run(self.store, self.id, old['revision'], 'Release an older claim')
        self.assertEqual(result['run']['status'], 'cancelled')
        self.assertEqual(self.store.get_item(self.id), old)


class DispatchOwnership(unittest.TestCase):
    setUp = test_dispatch.DispatchTests.setUp
    brief = test_dispatch.DispatchTests.brief

    def test_an_existing_preview_cannot_be_sent_or_claimed_after_automation_start(self):
        self.brief()
        agent, task = self.agent['id'], self.item['id']
        item = self.profile.store.save_item({'assigned_agent_id': agent}, item_id=task, expected_revision=1)
        body = {'agent_id': agent, 'directory_id': 'main', 'confirmed': True, 'expected_brief_revision': 1}
        preview = self.service.create_task_dispatch(task, body)['dispatch']
        event = self.service.enable_task_automation(task, dict(agent='codex', worktree_id='tree',
            expected_revision=item['revision'], brief_revision=1, client_token='request'))
        queue = AutomationQueue(self.profile.store)
        self.assertIsNotNone(queue.claim(queue.acquire(), event['id']))
        with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
            self.service.create_task_dispatch(task, body)
        with self.assertRaisesRegex(ProfileError, 'automation_managed_item'):
            self.service.mark_dispatch_sent(preview['id'])
        with self.profile.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            with self.assertRaisesRegex(WorkspaceError, 'run_conflict'):
                self.service.claim_dispatch_in_transaction(db, dispatch_id=preview['id'], task_id=task,
                    agent_id=agent, execution_run_id='run', expected_revision=item['revision'])
        self.assertEqual(self.service.cancel_task_dispatch(preview['id'])['delivery_state'], 'cancelled')


class NativeOwnership(test_native_progress.NativeFixture):
    def test_automation_delivery_cannot_be_used_for_native_feedback_even_after_closure(self):
        self.start()
        value = self.done()
        with self.store.connection() as c:
            c.execute("UPDATE task_deliveries SET source='automation_verify',native_run_id=NULL")
        with self.assertRaisesRegex(ProfileError, 'delivery_changed'):
            self.progress.save_feedback(self.item['id'], {'expected_revision': value['item']['revision'],
                'progress_revision': value['item']['progress_revision'], 'client_token': 'feedback',
                'source_delivery_id': value['current_delivery']['id'], 'body_text': 'fix', 'send': True})
        with self.store.connection() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0], 0)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM task_messages').fetchone()[0], 0)
        self.assertEqual(self.host.send_calls, 0)
