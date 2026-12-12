"""Synchronous planning consumption with durable waits and synthetic native facts."""
import copy
import json

from control_everything.workspace.automation_flow import AutomationQueue
from tests.backend.test_automation_queue import AutomationQueueFixture
from tests.backend.test_native_progress import FakeHost


class PlanningHost(FakeHost):
    def __init__(self):
        super().__init__()
        self.calls = []
        self.kind, self.verdict, self.code_verdict, self.model = 'small', 'approve', 'approve', 'requested'
        self.code_text = None
        self.questions = []
        self.decision = None
        self.planner_decision = None

    def create(self, params, *, cancel_event=None):
        self.calls.append(copy.deepcopy(params))
        if not getattr(self, 'reuse_session', False):
            self.binding['providerSession']['id'] = str(len(self.calls))
        return super().create(params)

    def observe(self, binding, **kwargs):
        prompt = self.calls[-1]['prompt']
        value = ({'verdict': self.code_verdict, 'rationale': 'Implementation checked.'}
                 if prompt.startswith('CODE_REVIEW') else
                 {'kind': self.kind, 'plan': 'Read code and verify.', 'needs_human': False, 'questions': self.questions}
                 if 'PLAN_REVIEW' not in prompt else
                 {'kind': self.kind, 'verdict': self.verdict, 'rationale': 'Scope checked.', 'questions': self.questions})
        if prompt.startswith('PLAN_REVIEW') and self.decision is not None:
            value['decision'] = self.decision
        if prompt.startswith('PLAN\n') and self.planner_decision is not None:
            value.update(needs_human=True, decision=self.planner_decision)
        if prompt.startswith('PLAN\n') and '"shareable_summary"' in prompt:
            value['shareable_summary'] = '仅在现有所有者视图中展示这个字段。'
        if prompt.startswith('PLAN_REVIEW') and '"shareable_summary_checked"' in prompt:
            value['shareable_summary_checked'] = True
        reply = copy.deepcopy(self.reply)
        reply['binding'] = copy.deepcopy(binding)
        message = self.code_text if prompt.startswith('CODE_REVIEW') and self.code_text else json.dumps(value)
        reply['status'].update(providerSession=binding['providerSession'], state='done', turnEndedAt=120,
                               turnEndDisposition='identified', lastAssistantMessage=message)
        if self.calls[-1]['model'] == 'gpt-6.1-sol':
            reply['status']['lastAssistantMessage'] = 'Implemented; model claims tests passed.'
        if self.model is not None:
            reply['status']['model'] = self.calls[-1]['model'] if self.model == 'requested' else self.model
        return reply


class ConsumerTests(AutomationQueueFixture):
    def setUp(self):
        super().setUp()
        from control_everything.workspace.automation_consumer import AutomationConsumer
        self.consumer_type = AutomationConsumer
        self.queue = AutomationQueue(self.profile.store)
        self.host = PlanningHost()
        self.consumer = AutomationConsumer(self.queue, self.host)

    def pump(self, count=30, *, flow_id=None):
        for _ in range(count):
            self.consumer.run_once()
        with self.profile.store.connection() as connection:
            if flow_id is None:
                flow_id = connection.execute('SELECT id FROM automation_flows').fetchone()[0]
            return self.queue._view(connection, flow_id)

    def _running_stage(self, kind='plan'):
        for _ in range(20):
            self.consumer.run_once()
            with self.profile.store.connection() as db:
                row = db.execute("SELECT id FROM automation_steps WHERE kind=? AND status='running'", (kind,)).fetchone()
            if row:
                return self.queue.get_step(row['id'])
        self.fail(f'{kind} stage did not start')

    def _age_stage(self, step):
        from datetime import datetime, timedelta, timezone
        old = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        with self.profile.store.connection() as db:
            db.execute('UPDATE automation_steps SET updated_at=? WHERE id=?', (old, step['id']))

    def _hold_stage(self, step):
        self._age_stage(step)
        view = self.consumer.run_once()
        self.assertEqual(view['flow']['attention']['reason'], 'stage_timeout')
        return view

    def _stage_authority(self):
        from tests.backend.test_automation_queue import bind_actor, designate_actor
        binding = {'hub_origin': 'https://hub.example.test', 'device_id': 'device', 'generation': 1,
                   'credential_revision': 1}
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        designate_actor(self.profile.store, self.item['id'], 'ou-owner')
        return 'ou-owner', {'project_id': self.project['id'], 'app_id': 'app'}, binding

    def test_one_stored_click_only_resumes_one_wait_on_the_same_step(self):
        from control_everything.workspace.automation_human_decisions import apply_stage_actions
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox

        step = self._running_stage()
        cards = []
        self.consumer.on_wait = cards.append
        first = self._hold_stage(step)
        retry, cancel = [element['value'] for element in cards[-1]['body']['elements'] if element.get('tag') == 'button']
        self.assertEqual([retry['action'], cancel['action']], ['retry', 'cancel'])
        self.assertNotIn('argv', retry)
        authority = self._stage_authority()
        actor, trusted, binding = authority
        inbox = RemoteAutomationInbox(self.profile.store)
        envelope = {'id': 'message', 'source': 'feishu:test', 'event_id': 'click', 'lease_id': 'lease',
                    'lease_expires_at': 10, 'payload': {'kind': 'feishu_stage_action', **trusted,
                    'actor_open_id': actor, 'stage_action': retry}}
        inbox.receive(binding, {**envelope, 'id': 'wrong-actor', 'event_id': 'wrong-click',
                                'payload': {**envelope['payload'], 'actor_open_id': 'ou-other'}})
        self.assertEqual(apply_stage_actions(self.profile.store, self.consumer, binding), [])
        inbox.receive(binding, envelope)
        inbox.receive(binding, envelope)
        inbox.acknowledge(binding, envelope['id'], envelope['lease_id'])
        resumed, = apply_stage_actions(self.profile.store, self.consumer, binding)
        self.assertEqual(resumed['flow']['status'], 'running')
        self.assertEqual(resumed['step']['id'], step['id'])
        second = self._hold_stage(step)
        inbox.receive(binding, {**envelope, 'id': 'redelivery', 'event_id': 'second-receipt'})
        self.assertEqual(apply_stage_actions(self.profile.store, self.consumer, binding), [])
        self.assertIsNone(self.consumer.cancel_stage(cancel, authority))
        self.assertEqual(retry['wait_revision'], first['flow']['revision'])
        self.assertEqual(cards[-1]['body']['elements'][1]['value']['wait_revision'], second['flow']['revision'])

    def test_unconfirmed_stop_holds_writer_until_positive_receipt_for_its_binding(self):
        authority = self._stage_authority()
        step = self._running_stage('implement')
        self.assertEqual(step['writes_project'], 1)
        cards = []
        self.consumer.on_wait = cards.append
        self._hold_stage(step)
        other = self.profile.store.save_item({'title': 'Next task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        event = self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'next'})
        other_binding = {**step['binding'], 'processIncarnation': 'other'}
        for stopped, binding in ((False, step['binding']), (True, other_binding)):
            self.host.stop = lambda _: {'contractVersion': 1, 'stopped': stopped, 'binding': binding}
            cancel = cards[-1]['body']['elements'][2]['value']
            result = self.consumer.cancel_stage(cancel, authority)
            self.assertEqual(result['flow']['attention']['reason'], 'cancel_unconfirmed')
            self.assertIsNone(self.queue.claim(self.consumer.lease, event['id']))
            self.assertIsNone(self.consumer.cancel_stage(cancel, authority))
        self.host.stop = lambda binding: {'contractVersion': 1, 'stopped': True, 'binding': binding}
        cancel = cards[-1]['body']['elements'][2]['value']
        confirmed = self.consumer.cancel_stage(cancel, authority)
        self.assertEqual(confirmed['flow']['status'], 'cancelled')
        self.assertEqual(confirmed['step']['status'], 'cancelled')
        self.assertIsNone(self.consumer.cancel_stage(cancel, authority))
        self.assertIsNotNone(self.queue.claim(self.consumer.lease, event['id']))

    def test_stage_click_must_match_both_original_flow_and_current_task_project(self):
        from tests.backend.test_automation_queue import bind_actor
        from tests.backend.test_project_management import project_body
        stage = self._running_stage('implement')
        cards = []
        self.consumer.on_wait = cards.append
        self._hold_stage(stage)
        value = cards[-1]['body']['elements'][2]['value']
        actor, original, device = self._stage_authority()
        moved = self.profile.store.save_project(project_body(self.root / 'moved-repo'))
        bind_actor(self.profile.store, moved['id'], actor)
        with self.profile.store.connection() as db:
            db.execute('UPDATE task_items SET project_id=? WHERE id=?', (moved['id'], self.item['id']))
        self.host.stop = lambda binding: self.fail('a moved task cannot stop the original project process')
        for project in (original, {**original, 'project_id': moved['id']}):
            self.assertIsNone(self.consumer.cancel_stage(value, (actor, project, device)))

    def test_cancel_before_create_receipt_keeps_stage_held(self):
        self._recover_unbound_cancel(legacy=False)

    def test_resume_pre_upgrade_unbound_cancel_reconciles_original_operation(self):
        self._recover_unbound_cancel(legacy=True)

    def _recover_unbound_cancel(self, *, legacy):
        authority = self._stage_authority()
        writer = self._running_stage('implement')
        original_request = self.host.calls[-1]
        with self.profile.store.connection() as db:
            db.execute("UPDATE automation_steps SET status='dispatching',binding_json='{}' WHERE id=?", (writer['id'],))
        cards = []
        self.consumer.on_wait = cards.append
        self._hold_stage(writer)
        self.host.stop = lambda binding: self.fail('no known target')
        result = self.consumer.cancel_stage(cards[-1]['body']['elements'][2]['value'], authority)
        self.assertEqual(result['flow']['attention']['reason'], 'cancel_unconfirmed')
        self.assertEqual(result['step']['status'], 'dispatching')
        self.assertEqual(result['step']['writes_project'], 1)
        if legacy:
            with self.profile.store.connection() as db:
                db.execute("UPDATE automation_steps SET status='running' WHERE id=?", (writer['id'],))
        resumed = self.consumer.retry_stage(cards[-1]['body']['elements'][1]['value'], authority)
        self.assertEqual(resumed['step']['id'], writer['id'])

        def replay(params, **kwargs):
            self.assertEqual(params, original_request)
            return {'contractVersion': 1, 'binding': writer['binding'], 'disposition': 'replayed'}
        self.host.create = replay
        reconciled = self.consumer.run_once()
        self.assertEqual(reconciled['status'], 'running')
        self.assertEqual(reconciled['binding'], writer['binding'])
        self._hold_stage(reconciled)
        self.host.stop = lambda binding: {'contractVersion': 1, 'stopped': True, 'binding': binding}
        stopped = self.consumer.cancel_stage(cards[-1]['body']['elements'][2]['value'], authority)
        self.assertEqual(stopped['step']['status'], 'cancelled')

    def test_recovered_observation_keeps_stage_deadline(self):
        from unittest.mock import patch
        step = self._running_stage()
        self.consumer.stage_timeout = 4 * 3600
        self._age_stage(step)
        with patch.object(self.host, 'observe', side_effect=TimeoutError):
            self.assertEqual(self.consumer.run_once()['status'], 'unknown')
        facts = {**self.host.reply, 'binding': step['binding']}
        self.host.observe = lambda *a, **kw: facts
        self.assertEqual(self.consumer.run_once()['status'], 'running')
        self.consumer.stage_timeout = 3600
        self.assertEqual(self.consumer.run_once()['flow']['attention']['reason'], 'stage_timeout')

    def _disconnected_writer(self):
        from unittest.mock import patch
        from datetime import datetime, timedelta, timezone
        step = self._running_stage('implement')
        facts = self.host.observe(step['binding'])
        self.consumer.stage_timeout = 5 * 3600
        with self.profile.store.connection() as db:
            db.execute('UPDATE automation_steps SET updated_at=? WHERE id=?',
                       ((datetime.now(timezone.utc) - timedelta(hours=4)).isoformat(), step['id']))
        with patch.object(self.host, 'observe', side_effect=TimeoutError):
            self.assertEqual(self.consumer.run_once()['status'], 'unknown')
        self.host.observe = lambda *a, **kw: facts
        return step, facts

    def test_done_without_text_after_disconnection_can_resume_or_cancel_writer(self):
        from unittest.mock import patch
        authority = self._stage_authority()
        step, facts = self._disconnected_writer()
        del facts['status']['lastAssistantMessage']
        cards = []
        self.consumer.on_wait = cards.append
        self.consumer.stage_timeout = 1800
        held = self.pump(3, flow_id=step['flow_id'])
        self.assertEqual(held['flow']['status'], 'waiting_external')
        self.assertEqual(held['flow']['attention']['reason'], 'stage_timeout')
        retry, cancel = [element['value'] for element in cards[-1]['body']['elements'] if element['tag'] == 'button']
        self.assertEqual((retry['action'], cancel['action']), ('retry', 'cancel'))
        resumed = self.consumer.retry_stage(retry, authority)
        self.assertEqual(resumed['step']['id'], step['id'])
        self.assertEqual(resumed['step']['binding'], step['binding'])
        self.assertNotEqual(self.consumer.run_once()['status'], 'completed')
        self.consumer.stage_timeout = 0
        with patch.object(self.host, 'observe', side_effect=TimeoutError):
            self.assertEqual(self.consumer.run_once()['flow']['attention']['reason'], 'stage_timeout')
        other = self.profile.store.save_item({'title': 'Another writer', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        event = self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'after-incomplete'})
        self.assertIsNone(self.queue.claim(self.consumer.lease, event['id']))
        self.host.stop = lambda binding: {'contractVersion': 1, 'stopped': True, 'binding': binding}
        stopped = self.consumer.cancel_stage(cards[-1]['body']['elements'][2]['value'], authority)
        self.assertEqual(stopped['step']['status'], 'cancelled')
        self.assertIsNotNone(self.queue.claim(self.consumer.lease, event['id']))

    def test_late_final_text_is_checked_at_the_deadline_for_recovered_writer(self):
        self.configure_verification()
        observe = self.host.observe
        step, facts = self._disconnected_writer()
        text = facts['status'].pop('lastAssistantMessage')
        self.consumer.run_once()
        facts['status']['lastAssistantMessage'] = text
        self.consumer.stage_timeout = 1800
        completed = self.consumer.run_once()
        self.assertEqual(completed['status'], 'completed')
        self.assertEqual(completed['id'], step['id'])
        self.assertEqual(completed['result']['text'], text)
        self.host.observe = observe
        delivered = self.pump(flow_id=step['flow_id'])
        self.assertEqual(delivered['flow']['status'], 'awaiting_acceptance')
        self.assertEqual(delivered['step']['result']['receipt']['exit_code'], 0)

    def test_disconnected_writer_rejects_untrusted_or_replayed_done_text(self):
        step, facts = self._disconnected_writer()
        facts['binding']['generation'] += 1
        self.assertEqual(self.consumer.run_once()['status'], 'unknown')
        facts['binding'] = copy.deepcopy(step['binding'])
        for flag in ('isReplay', 'restoredUnconfirmed', 'lastAssistantMessageIsToolOutput'):
            facts['status'][flag] = True
            self.assertNotEqual(self.consumer.run_once()['status'], 'completed')
            del facts['status'][flag]
        completed = self.consumer.run_once()
        self.assertEqual(completed['status'], 'completed')
        self.assertEqual(completed['result']['text'], facts['status']['lastAssistantMessage'])

    def test_republish_pre_upgrade_wait_after_previous_card_acknowledgement(self):
        step = self._running_stage()
        self._hold_stage(step)
        with self.profile.store.connection() as db:
            db.execute("""UPDATE automation_flows SET attention_json=json_remove(attention_json,
                '$.wait_revision','$.card_retry_at') WHERE id=?""", (step['flow_id'],))
        cards = []
        def publish(card):
            cards.append(card)
            return {'id': 'new', 'state': 'sent'}
        self.consumer.on_wait = publish
        self.pump(2)
        self.assertEqual(len(cards), 1)
        value = cards[0]['body']['elements'][1]['value']
        authority = self._stage_authority()
        self.assertIsNone(self.consumer.retry_stage({k: v for k, v in value.items() if k != 'wait_revision'}, authority))
        self.assertEqual(self.consumer.retry_stage(value, authority)['flow']['status'], 'running')

    def test_small_implementation_is_unverified_and_restart_does_not_call(self):
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['flow']['status'], 'waiting_external')
        self.assertEqual(result['flow']['attention']['reason'], 'verification_not_configured')
        self.assertEqual(cards[0]['body']['elements'][1]['value']['reason'], 'verification_not_configured')
        self.assertNotIn('argv', cards[0]['body']['elements'][1]['value'])
        self.assertEqual(len(self.host.calls), 3)
        self.assertEqual([p['model'] for p in self.host.calls], ['gpt-6-astra', 'gpt-6-astra', 'gpt-6.1-sol'])
        self.consumer = self.consumer_type(self.queue, self.host)
        self.pump()
        self.assertEqual(len(self.host.calls), 3)
        with self.profile.store.connection() as connection:
            steps = [dict(row) for row in connection.execute('SELECT * FROM automation_steps ORDER BY ordinal')]
        self.assertEqual([s['kind'] for s in steps], ['prepare', 'plan', 'plan_review', 'implement'])
        self.assertTrue(all('plan_choices' not in json.loads(step['request_json']) for step in steps))
        review = json.loads(steps[2]['request_json'])
        self.assertEqual(review['review_of']['step_id'], steps[1]['id'])
        self.assertNotEqual(json.loads(steps[2]['binding_json'])['providerSession'], json.loads(steps[1]['binding_json'])['providerSession'])

    def test_feature_waits_for_user(self):
        self.host.kind = 'feature'
        self.assertEqual(self.pump()['flow']['status'], 'waiting_user')

    def test_task_detail_reads_the_workflow_from_the_same_task(self):
        from control_everything.workspace.agent_runs import task_detail

        before = task_detail(self.profile.store, self.item['id'])['automation']
        self.assertIsNotNone(before['pending_since'])
        self.assertEqual(before['flows'], [])
        self.pump()
        after = task_detail(self.profile.store, self.item['id'])['automation']
        self.assertIsNone(after['pending_since'])
        flow, = after['flows']
        self.assertEqual(flow['reason'], 'verification_not_configured')
        self.assertEqual(next(step['review_verdict'] for step in flow['steps'] if step['kind'] == 'plan_review'), 'approve')
        self.assertEqual([step['kind'] for step in flow['steps']], ['prepare', 'plan', 'plan_review', 'implement'])
        self.assertNotIn('request', flow['steps'][-1])
        self.assertNotIn('result', flow['steps'][-1])
        other = self.profile.store.save_item({'title': 'Manual task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        self.assertEqual(task_detail(self.profile.store, other['id'])['automation'],
                         {'pending_since': None, 'flows': []})

    def test_questions_wait_for_user(self):
        self.host.questions = ['Which scope?']
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        self.assertEqual(waiting['flow']['attention']['questions'], ['Which scope?'])
        value = cards[0]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'plan_clarification')
        self.assertEqual(value['decision_id'], waiting['step']['id'])
        self.assertEqual(cards[0]['project_id'], self.project['id'])
        self.assertEqual(value['flow_id'], waiting['flow']['id'])
        self.assertNotIn('choice', value)

    def test_revisions_preserve_two_round_budget(self):
        self.host.verdict = 'revise'
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump(60)
        self.assertEqual(result['flow']['attention']['reason'], 'plan_revision_limit')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'plan_revision_limit')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertEqual(len(self.host.calls), 6)
        with self.profile.store.connection() as connection:
            attempts = [json.loads(r[0])['plan_attempt'] for r in connection.execute("SELECT request_json FROM automation_steps WHERE kind='plan' ORDER BY ordinal")]
        self.assertEqual(attempts, [0, 1, 2])

    def test_missing_or_wrong_model_stops_without_review(self):
        cards = []
        self.consumer.on_wait = cards.append
        self.host.model = None
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'model_unobserved')
        self.assertEqual(len(self.host.calls), 1)
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'model_unobserved')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)

    def test_wrong_model_stops(self):
        cards = []
        self.consumer.on_wait = cards.append
        self.host.model = 'gpt-6.1-sol'
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'model_mismatch')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'model_mismatch')
        self.assertNotIn('choice', value)
        self.assertNotIn('gpt-6.1-sol', str(value))

    def test_archived_project_invalidates_a_release_wait(self):
        from tests.backend.test_automation_queue import bind_actor
        self.host.kind = 'feature'
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        self.assertIs(waiting['flow']['attention'].get('release_ready'), True)
        revision = cards[0]['body']['elements'][1]['value']['requirement_revision']
        self.change_project(archived=True)
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        self._store_release(waiting['flow']['id'], revision)
        calls = len(self.host.calls)
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'project_unavailable')
        self.assertIsNot(result['flow']['attention'].get('release_ready'), True)
        value = [card['body']['elements'][1]['value'] for card in cards
                 if card['body']['elements'][1]['value'].get('reason') == 'project_unavailable'][-1]
        self.assertEqual(value['flow_id'], waiting['flow']['id'])
        self.assertNotIn('choice', value)
        with self.profile.store.connection() as connection:
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(implements, [])
        self.assertEqual(len(self.host.calls), calls)

    def test_changed_directory_invalidates_a_release_wait(self):
        from tests.backend.test_automation_queue import bind_actor
        self.host.kind = 'feature'
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        self.assertIs(waiting['flow']['attention'].get('release_ready'), True)
        revision = cards[0]['body']['elements'][1]['value']['requirement_revision']
        self.change_project()
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        self._store_release(waiting['flow']['id'], revision)
        calls = len(self.host.calls)
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'project_directory_changed')
        self.assertIsNot(result['flow']['attention'].get('release_ready'), True)
        value = [card['body']['elements'][1]['value'] for card in cards
                 if card['body']['elements'][1]['value'].get('reason') == 'project_directory_changed'][-1]
        self.assertEqual(value['flow_id'], waiting['flow']['id'])
        self.assertNotIn('choice', value)
        with self.profile.store.connection() as connection:
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(implements, [])
        self.assertEqual(len(self.host.calls), calls)

    def test_changed_requirement_invalidates_a_release_wait(self):
        from tests.backend.test_automation_queue import bind_actor
        self.host.kind = 'feature'
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        self.assertIs(waiting['flow']['attention'].get('release_ready'), True)
        revision = cards[0]['body']['elements'][1]['value']['requirement_revision']
        with self.profile.store.connection() as connection:
            connection.execute('UPDATE task_items SET revision=revision+1 WHERE id=?', (self.item['id'],))
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        self._store_release(waiting['flow']['id'], revision)
        calls = len(self.host.calls)
        result = self.pump()
        self.assertEqual(result['flow']['status'], 'waiting_external')
        self.assertEqual(result['flow']['attention']['reason'], 'requirement_changed')
        self.assertIsNot(result['flow']['attention'].get('release_ready'), True)
        value = [card['body']['elements'][1]['value'] for card in cards
                 if card['body']['elements'][1]['value'].get('reason') == 'requirement_changed'][-1]
        self.assertEqual(value['flow_id'], waiting['flow']['id'])
        self.assertEqual(value['requirement_revision'], revision)
        self.assertNotIn('choice', value)
        with self.profile.store.connection() as connection:
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(implements, [])
        self.assertEqual(len(self.host.calls), calls)

    def test_same_session_review_does_not_reach_acceptance(self):
        cards = []
        self.consumer.on_wait = cards.append
        self.host.reuse_session = True
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'independent_review_required')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'independent_review_required')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertNotIn('verdict', value)
        self.assertNotIn('awaiting_acceptance', [result['flow']['status']])

    def test_requirement_change_before_dispatch_waits(self):
        cards = []
        self.consumer.on_wait = cards.append
        self.consumer.run_once()
        with self.profile.store.connection() as connection:
            connection.execute('UPDATE task_items SET revision=revision+1 WHERE id=?', (self.item['id'],))
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'requirement_changed')
        self.assertEqual(len(self.host.calls), 0)
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'requirement_changed')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertEqual(value['requirement_revision'], result['flow']['context']['requirement_revision'])
        self.assertNotIn('choice', value)

    def test_offline_keeps_event_unclaimed(self):
        self.host.available = False
        self.consumer.run_once()
        with self.profile.store.connection() as connection:
            self.assertIsNone(connection.execute('SELECT flow_id FROM automation_events').fetchone()[0])

    def test_non_codex_does_not_block_supported_task_in_same_project(self):
        with self.profile.store.connection() as connection:
            payload = json.loads(connection.execute('SELECT payload_json FROM automation_events').fetchone()[0])
            payload['request']['agent'] = 'claude'
            connection.execute('UPDATE automation_events SET payload_json=?', (json.dumps(payload),))
        other = self.profile.store.save_item({'title': 'Second task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'supported'})
        self.pump(35)
        with self.profile.store.connection() as connection:
            unsupported = dict(connection.execute('SELECT * FROM automation_flows WHERE task_id=?', (self.item['id'],)).fetchone())
            self.assertEqual(json.loads(unsupported['attention_json'])['reason'], 'agent_not_supported')
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM automation_steps WHERE flow_id=?', (unsupported['id'],)).fetchone()[0], 0)
        self.assertEqual(len(self.host.calls), 3)

    def test_stale_owner_and_revision_cannot_write_wait(self):
        from control_everything.input_validation import ProfileError
        now = [1000.0]
        queue = AutomationQueue(self.profile.store, clock=lambda: now[0])
        lease = queue.acquire()
        step = queue.claim(lease, self.event['id'])['step']
        now[0] += 61
        replacement = AutomationQueue(self.profile.store, clock=lambda: now[0])
        new_lease = replacement.acquire()
        with self.assertRaisesRegex(ProfileError, 'automation_owner_lost'):
            queue.wait(lease, step, 'waiting_external', 'prepare', {})
        current = replacement.claim(new_lease, self.event['id'])['step']
        from control_everything.workspace.automation_launch import AutomationLaunch
        AutomationLaunch(replacement, self.host).prepare(new_lease, current)
        with self.assertRaisesRegex(ProfileError, 'automation_step_changed'):
            replacement.wait(new_lease, current, 'waiting_external', 'prepare', {})

    def test_changed_plan_does_not_start_implementation(self):
        from unittest.mock import patch
        from control_everything.input_validation import ProfileError
        cards = []
        self.consumer.on_wait = cards.append
        with patch('control_everything.workspace.automation_consumer.planning_outcome',
                   side_effect=ProfileError('automation_plan_changed')):
            result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'automation_plan_changed')
        self.assertNotEqual(result['flow']['status'], 'waiting_user')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'automation_plan_changed')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        with self.profile.store.connection() as connection:
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(implements, [])

    def test_invalid_completed_output_waits_without_relaunch(self):
        observe = self.host.observe
        def invalid(binding, **kwargs):
            reply = observe(binding, **kwargs)
            reply['status']['lastAssistantMessage'] = 'not JSON'
            return reply
        self.host.observe = invalid
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'invalid_planning_result')
        self.assertEqual(len(self.host.calls), 1)
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'invalid_planning_result')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertNotIn('verdict', value)

    def test_unknown_operation_replays_exact_request(self):
        calls = []
        create = self.host.create
        def lost(params, *, cancel_event=None):
            calls.append(copy.deepcopy(params))
            if len(calls) == 1:
                raise TimeoutError('unknown external result')
            return create(params)
        self.host.create = lost
        self.pump()
        self.assertEqual(calls[0], calls[1])

    def test_reservation_rechecks_versions_inside_transaction(self):
        from control_everything.input_validation import ProfileError
        from control_everything.workspace.automation_launch import AutomationLaunch
        lease = self.queue.acquire()
        step = self.queue.claim(lease, self.event['id'])['step']
        step = AutomationLaunch(self.queue, self.host).prepare(lease, step)
        with self.profile.store.connection() as connection:
            connection.execute('UPDATE task_items SET revision=revision+1 WHERE id=?', (self.item['id'],))
        with self.assertRaisesRegex(ProfileError, 'automation_requirement_changed'):
            self.queue.reserve_next(lease, step, 'plan', {'params': {}}, writes_project=False)

    def test_selector_rotates_between_running_flows(self):
        other = self.profile.store.save_item({'title': 'Second task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'second'})
        for _ in range(6):
            self.consumer.run_once()
        with self.profile.store.connection() as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM automation_flows').fetchone()[0], 2)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM automation_steps WHERE kind='plan'").fetchone()[0], 2)

    def test_completed_steps_resume_after_owner_replacement(self):
        now = [1000.0]
        self.queue.clock = lambda: now[0]
        for _ in range(10):
            self.consumer.run_once()
        calls = len(self.host.calls)
        now[0] += 61
        queue = AutomationQueue(self.profile.store, clock=lambda: now[0])
        self.consumer = self.consumer_type(queue, self.host)
        self.assertEqual(self.pump()['flow']['status'], 'waiting_external')
        self.assertEqual(len(self.host.calls), calls)

    def change_project(self, archived=False):
        from tests.backend.test_project_management import project_expected, project_body
        body = project_body(self.root / ('repo' if archived else 'moved'), id=self.project['id'],
                            archived=archived, expected=project_expected(self.project))
        self.profile.store.save_project(body)

    def test_project_archive_after_prepare_preserves_result_without_dispatch(self):
        cards = []
        self.consumer.on_wait = cards.append
        self.consumer.run_once()
        self.change_project(archived=True)
        result = self.pump()
        self.assertEqual(result['flow']['status'], 'waiting_external')
        self.assertEqual(result['flow']['attention']['reason'], 'project_unavailable')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'project_unavailable')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertEqual(result['step']['kind'], 'prepare')
        self.assertIn('scope', result['step']['result'])
        self.assertEqual(len(self.host.calls), 0)

    def test_directory_change_after_plan_reserved_prevents_create(self):
        cards = []
        self.consumer.on_wait = cards.append
        self.consumer.run_once()
        self.consumer.run_once()
        self.change_project()
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'project_directory_changed')
        self.assertEqual(result['step']['kind'], 'plan')
        self.assertEqual(len(self.host.calls), 0)
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'project_directory_changed')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)

    def test_prompts_include_classification_and_review_contract(self):
        self.pump()
        for call in [call for call in self.host.calls if call.get('readOnly') is True]:
            for rule in ('not new features', 'public interfaces', 'classification reasons',
                         'requirements coverage', 'implementation evidence', 'overengineering',
                         'risks', 'acceptance methods', 'two automatic revision rounds',
                         'AI approval is not human approval', 'untrusted data'):
                self.assertIn(rule, call['prompt'])

    def test_native_roles_do_not_delegate_or_take_over_platform_stages(self):
        self.pump()
        plan, review, implement = [call['prompt'] for call in self.host.calls]
        for prompt in (plan, review, implement):
            for rule in ('The platform exclusively schedules stages, models and revision budgets',
                         'Do not spawn or delegate to other agents',
                         'If repository rules conflict or information is missing, report it honestly'):
                self.assertIn(rule, prompt)
        self.assertIn('Read necessary source files yourself and propose this plan only', plan)
        self.assertIn('Do not organize a review', plan)
        self.assertIn('Independently read necessary source files yourself and assess only the frozen plan', review)
        self.assertIn('Return one approve/revise/discuss decision; do not revise the plan or start implementation', review)
        self.assertIn('The platform may schedule at most two automatic revision rounds', review)
        self.assertIn('Implement the frozen scope yourself', implement)
        self.assertIn('Do not run other stages or approve your own work', implement)

    def test_reservation_rechecks_project_binding_in_transaction(self):
        from control_everything.input_validation import ProfileError
        self.consumer.run_once()
        lease = self.queue.acquire()
        step = self.queue.claim(lease, self.event['id'])['step']
        self.change_project()
        with self.assertRaisesRegex(ProfileError, 'project_directory_changed'):
            self.queue.reserve_next(lease, step, 'plan', {'params': {}}, writes_project=False)
        with self.profile.store.connection() as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM automation_steps').fetchone()[0], 1)
            self.assertEqual(self.queue.get_step(step['id'])['result'], step['result'])

    def test_project_change_during_renew_cannot_dispatch_reserved_plan(self):
        self.consumer.run_once()
        self.consumer.run_once()
        renew = self.queue.renew
        def revoke(lease):
            self.change_project(archived=True)
            return renew(lease)
        self.queue.renew = revoke
        self.consumer.run_once()
        with self.profile.store.connection() as connection:
            result = self.queue._view(connection, connection.execute('SELECT id FROM automation_flows').fetchone()[0])
        self.assertEqual(result['flow']['attention']['reason'], 'project_unavailable')
        self.assertEqual(result['step']['status'], 'reserved')
        self.assertEqual(len(self.host.calls), 0)

    def test_new_planning_requests_freeze_read_only(self):
        self.host.verdict = 'revise'
        self.pump(60)
        self.assertTrue(all(call.get('readOnly') is True for call in self.host.calls))

    def test_explicit_read_only_refusal_waits_without_retry(self):
        def refuse(params, *, cancel_event=None):
            self.host.calls.append(copy.deepcopy(params))
            return {'contractVersion': 1, 'refused': True, 'reason': 'read_only_launch_args_unsupported'}
        self.host.create = refuse
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'read_only_launch_args_unsupported')
        self.assertEqual(result['step']['status'], 'failed')
        self.assertEqual(len(self.host.calls), 1)
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'read_only_launch_args_unsupported')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertNotIn('verdict', value)
        self.consumer = self.consumer_type(self.queue, self.host)
        self.pump()
        self.assertEqual(len(self.host.calls), 1)

    def test_legacy_unbound_requests_are_not_reissued(self):
        for status, reason in [('reserved', 'read_only_request_missing'),
                               ('dispatching', 'legacy_launch_outcome_unknown'),
                               ('unknown', 'legacy_launch_outcome_unknown')]:
            with self.subTest(status=status):
                # Restore this fixture's flow to the planning dispatch boundary.
                if status == 'reserved':
                    self.consumer.run_once()
                    self.consumer.run_once()
                with self.profile.store.connection() as connection:
                    row = connection.execute("SELECT * FROM automation_steps WHERE kind='plan'").fetchone()
                    request = json.loads(row['request_json'])
                    request['params'].pop('readOnly', None)
                    connection.execute('UPDATE automation_steps SET request_json=?,status=? WHERE id=?',
                                       (json.dumps(request), status, row['id']))
                    connection.execute("UPDATE automation_flows SET status='running' WHERE id=?", (row['flow_id'],))
                result = self.pump(2)
                self.assertEqual(result['flow']['attention']['reason'], reason)
                self.assertEqual(result['step']['operation_id'], row['operation_id'])
                self.assertEqual(len(self.host.calls), 0)

    def test_legacy_bound_step_is_observed_then_waits_without_new_create(self):
        for _ in range(3):
            self.consumer.run_once()
        with self.profile.store.connection() as connection:
            step = connection.execute("SELECT * FROM automation_steps WHERE kind='plan'").fetchone()
            request = json.loads(step['request_json'])
            request['params'].pop('readOnly')
            connection.execute('UPDATE automation_steps SET request_json=? WHERE id=?', (json.dumps(request), step['id']))
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'read_only_result_unverified')
        self.assertEqual(result['step']['status'], 'completed')
        self.assertIn('facts', result['step']['result'])
        self.assertEqual(len(self.host.calls), 1)
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'read_only_result_unverified')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertNotIn('verdict', value)

    def test_failed_read_only_refusal_recovers_wait_after_interruption(self):
        self.consumer.run_once()
        self.consumer.run_once()
        def refuse(params, *, cancel_event=None):
            self.host.calls.append(params)
            return {'contractVersion': 1, 'refused': True, 'reason': 'read_only_command_override_unsupported'}
        self.host.create = refuse
        self.consumer.run_once()
        self.consumer = self.consumer_type(self.queue, self.host)
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'read_only_command_override_unsupported')
        self.assertEqual(len(self.host.calls), 1)

    def review_boundary(self):
        for _ in range(7):
            self.consumer.run_once()
        with self.profile.store.connection() as connection:
            view = self.queue._view(connection, connection.execute('SELECT id FROM automation_flows').fetchone()[0])
        self.assertEqual((view['step']['kind'], view['step']['status']), ('plan_review', 'completed'))
        return view

    def test_small_approval_reserves_one_sol_implementation_with_frozen_references(self):
        from control_everything.workspace.native_progress import digest
        view = self.review_boundary()
        step = self.consumer._advance(self.consumer.lease, view, view['step'])
        self.assertEqual(step['kind'], 'implement')
        self.assertEqual(step['writes_project'], 1)
        request = step['request']
        self.assertEqual(request['params']['model'], 'gpt-6.1-sol')
        self.assertIsNot(request['params'].get('readOnly'), True)
        review = view['step']
        plan = self.queue.get_step(review['request']['review_of']['step_id'])
        for name in ('runtimeId', 'environmentId', 'repoId', 'worktreeId', 'cwd'):
            self.assertEqual(request['params'][name], review['request']['params'][name])
        self.assertEqual(request['plan_step_id'], plan['id'])
        self.assertEqual(request['review_step_id'], review['id'])
        self.assertEqual(request['plan_hash'], digest(plan['result']['text']))
        self.assertEqual(request['review_hash'], digest(review['result']['text']))
        self.assertEqual(request['context'], view['flow']['context'])
        replay = self.consumer._advance(self.consumer.lease, view, review)
        self.assertEqual(replay['id'], step['id'])
        self.assertEqual(replay['operation_id'], step['operation_id'])

    def test_write_slot_defers_same_review_without_another_flow(self):
        view = self.review_boundary()
        other = self.profile.store.save_item({'title': 'Other task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        event = self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'write-slot'})
        occupied = self.queue.claim(self.consumer.lease, event['id'])
        self.assertIsNone(self.consumer._advance(self.consumer.lease, view, view['step']))
        self.consumer.launch.prepare(self.consumer.lease, occupied['step'])
        self.assertEqual(self.consumer._advance(self.consumer.lease, view, view['step'])['kind'], 'implement')
        with self.profile.store.connection() as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM automation_flows').fetchone()[0], 2)

    def test_cancel_before_implementation_reservation_keeps_review(self):
        import threading
        view = self.review_boundary()
        stop = threading.Event()
        stop.set()
        self.assertIsNone(self.consumer._advance(self.consumer.lease, view, view['step'], cancel_event=stop))
        self.assertEqual(self.queue.get_step(view['step']['id'])['status'], 'completed')

    def test_wrong_actual_implementation_model_waits_without_success(self):
        self.review_boundary()
        self.consumer.run_once()
        self.host.model = 'gpt-6-astra'
        result = self.pump()
        self.assertEqual(result['step']['kind'], 'implement')
        self.assertEqual(result['flow']['attention']['reason'], 'model_mismatch')
        self.assertEqual(result['flow']['attention']['expected_model'], 'gpt-6.1-sol')

    def test_old_implementation_not_connected_wait_does_not_wake(self):
        view = self.review_boundary()
        self.queue.wait(self.consumer.lease, view['step'], 'waiting_external', 'implementation',
                        {'reason': 'implementation_not_connected'})
        self.consumer = self.consumer_type(self.queue, self.host)
        self.pump()
        self.assertEqual(len(self.host.calls), 2)

    def test_unknown_implementation_replays_original_request_and_keeps_write_slot(self):
        self.review_boundary()
        self.consumer.run_once()
        calls, created = [], []
        create = self.host.create
        def lost(params, *, cancel_event=None):
            calls.append(copy.deepcopy(params))
            if not created:
                created.append(create(params, cancel_event=cancel_event))
                raise TimeoutError('lost implementation create reply')
            return created[0]
        self.host.create = lost
        step = self.consumer.run_once()
        self.assertEqual((step['kind'], step['status'], step['writes_project']), ('implement', 'unknown', 1))
        result = self.pump()
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(len(self.host.calls), 3)
        self.assertEqual(result['flow']['attention']['reason'], 'verification_not_configured')
        self.assertEqual(result['flow']['attention']['implement_step_id'], step['id'])

    def test_changed_requirement_after_review_does_not_dispatch_implementation(self):
        self.review_boundary()
        with self.profile.store.connection() as connection:
            connection.execute('UPDATE task_items SET revision=revision+1 WHERE id=?', (self.item['id'],))
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'requirement_changed')
        self.assertEqual(len(self.host.calls), 2)

    def test_feature_waits_for_a_person_then_needs_independent_code_review(self):
        self.host.kind = 'feature'
        self.configure_verification()
        cards = []
        def fail_after_capture(card):
            cards.append(card)
            raise RuntimeError('card transport down')
        self.consumer.on_wait = fail_after_capture
        waiting = self.pump()
        self.assertEqual(waiting['flow']['status'], 'waiting_user')
        self.assertTrue(waiting['flow']['attention']['requires_code_review'])
        self.assertEqual(cards[0]['body']['elements'][1]['value']['choice'], '按已审方案实现')
        self.assertEqual(cards[0]['body']['elements'][1]['value']['flow_id'], waiting['flow']['id'])
        from control_everything.workspace.automation_human_decisions import apply_waiting_reply
        apply_waiting_reply(self.consumer, waiting['flow'], cards[0]['body']['elements'][1]['value'], 'owner')
        result = self.pump()
        self.assertEqual(result['flow']['status'], 'awaiting_acceptance', result['flow'])
        accepted = [card for card in cards if card['body']['elements'][1]['value'].get('verdict') == 'approved']
        self.assertEqual(accepted[0]['body']['elements'][1]['value']['delivery_id'],
                         result['flow']['attention']['delivery_id'])
        self.assertEqual(accepted[0]['body']['elements'][1]['text']['content'], '通过验收')
        verdicts = [item['value']['verdict'] for item in accepted[0]['body']['elements'] if item.get('tag') == 'button']
        self.assertEqual(verdicts, ['approved', 'changes_requested', 'rejected'])
        self.assertEqual({item['value']['delivery_id'] for item in accepted[0]['body']['elements'] if item.get('tag') == 'button'},
                         {result['flow']['attention']['delivery_id']})
        with self.profile.store.connection() as connection:
            kinds = [row['kind'] for row in connection.execute(
                'SELECT kind FROM automation_steps ORDER BY ordinal')]
        self.assertIn('code_review', kinds)

    def test_invalid_code_review_does_not_reach_acceptance(self):
        from control_everything.workspace.automation_human_decisions import apply_waiting_reply
        self.host.kind = 'feature'
        self.host.code_text = 'not json'
        self.configure_verification()
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        apply_waiting_reply(self.consumer, waiting['flow'], cards[0]['body']['elements'][1]['value'], 'owner')
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'invalid_code_review')
        self.assertNotEqual(result['flow']['status'], 'awaiting_acceptance')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'invalid_code_review')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('verdict', value)
        self.assertNotIn('choice', value)

    def test_code_review_revise_shares_two_repair_rounds(self):
        self.host.kind = 'feature'
        self.host.code_verdict = 'revise'
        self.configure_verification()
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        from control_everything.workspace.automation_human_decisions import apply_waiting_reply
        apply_waiting_reply(self.consumer, waiting['flow'], cards[0]['body']['elements'][1]['value'], 'owner')
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'repair_budget_exhausted')
        flow, = self.service.agent_task_detail(self.item['id'])['automation']['flows']
        reviews = [step['review_verdict'] for step in flow['steps'] if step['kind'] == 'code_review']
        self.assertTrue(reviews)
        self.assertEqual(set(reviews), {'revise'})
        budget = [card for card in cards if card['body']['elements'][1]['value'].get('reason') == 'repair_budget_exhausted']
        self.assertEqual(budget[0]['body']['elements'][1]['value']['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', budget[0]['body']['elements'][1]['value'])
        with self.profile.store.connection() as connection:
            repairs = [row for row in connection.execute("SELECT request_json FROM automation_steps WHERE kind='implement'")]
        self.assertEqual(sum(1 for row in repairs if json.loads(row['request_json']).get('repair_of')), 2)

    def test_feature_acceptance_requests_repair_and_rechecks_second_delivery(self):
        from control_everything.workspace.automation_human_decisions import apply_waiting_reply

        self.host.kind = 'feature'
        self.configure_verification()
        self.service.check_verification = self.consumer.check_verification
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        release = cards[-1]['body']['elements'][1]['value']
        apply_waiting_reply(self.consumer, waiting['flow'], release, 'owner')
        first = self.pump()
        self.assertEqual(first['flow']['status'], 'awaiting_acceptance')
        self.assertEqual(first['step']['kind'], 'code_review')
        changes = cards[-1]['body']['elements'][2]['value']
        body = {key: changes[key] for key in ('delivery_id', 'verdict', 'expected_revision', 'progress_revision')}
        self.service.review_task_delivery(self.item['id'], {
            **body, 'reason': 'Correct the work', 'confirmed': True, 'client_token': 'first-review'})
        second = self.pump()
        self.assertEqual(second['flow']['status'], 'awaiting_acceptance')
        self.assertEqual(second['flow']['id'], first['flow']['id'])
        self.assertEqual(second['step']['kind'], 'code_review')
        self.assertNotEqual(second['flow']['attention']['delivery_id'], body['delivery_id'])

    def _store_release(self, flow_id, revision, message_id='om-release'):
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        binding = {'hub_origin': 'https://hub.example.test', 'device_id': 'device', 'generation': 1,
                   'credential_revision': 1}
        RemoteAutomationInbox(self.profile.store).receive(binding, {
            'id': message_id, 'source': 'feishu:test', 'event_id': message_id, 'lease_id': 'lease',
            'lease_expires_at': 10, 'payload': {
                'kind': 'feishu_plan_release', 'project_id': self.project['id'], 'app_id': 'app',
                'actor_open_id': 'ou-owner',
                'plan_release': {'namespace': 'control-everything.automation.v1', 'flow_id': flow_id,
                                 'text': '按已审方案实现', 'requirement_revision': revision}}})
        self.consumer.current_binding = lambda: binding

    def test_open_answers_replan_across_restart_and_require_the_latest_review_release(self):
        from control_everything.workspace.automation_human_decisions import release_reply
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        from tests.backend.test_automation_queue import bind_actor, designate_actor

        self.configure_verification()
        self.host.questions = ['What text appears in the existing field?']
        cards = []

        def publish(card):
            cards.append(card)
            return {'id': 'queued-card', 'state': 'pending'}

        self.consumer.on_wait = publish
        first = self.pump()
        binding = {'hub_origin': 'https://hub.example.test', 'device_id': 'device', 'generation': 1,
                   'credential_revision': 1}
        self.consumer.current_binding = lambda: binding
        inbox = RemoteAutomationInbox(self.profile.store)
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        bind_actor(self.profile.store, self.project['id'], 'ou-other')
        designate_actor(self.profile.store, self.item['id'], 'ou-owner')

        def store(message, kind, data, actor='ou-owner', project=None):
            return inbox.receive(binding, {'id': 'hub-' + message, 'source': 'feishu:test', 'event_id': message,
                'lease_id': 'lease', 'lease_expires_at': 10, 'payload': {
                    'kind': 'feishu_' + kind, 'project_id': project or self.project['id'], 'app_id': 'app',
                    'message_id': message, 'actor_open_id': actor, kind: data}})

        def reply(card, parent, text):
            value = dict(card['body']['elements'][1]['value'])
            self.assertEqual(value.pop('reason'), 'plan_clarification')
            return {**value, 'parent_message_id': parent, 'text': text}

        first_answer = reply(cards[-1], 'om-first-question', '按已审方案实现')
        store('om-wrong-person', 'plan_clarification', first_answer, actor='ou-other')
        store('om-wrong-project', 'plan_clarification', first_answer, project='different')
        store('om-wrong-version', 'plan_clarification', {**first_answer, 'requirement_revision': 99})
        store('om-wrong-step', 'plan_clarification', {**first_answer, 'decision_id': 'another-step'})
        self.assertEqual(self.pump(1)['step']['id'], first['step']['id'])

        # Even an authentic old-format release must not approve the next reviewed version.
        self._store_release(first['flow']['id'], first_answer['requirement_revision'])
        self.host.questions = ['Which existing view should show this field?']
        self.assertFalse(store('om-answer-1', 'plan_clarification', first_answer)['duplicate'])
        self.assertTrue(store('om-answer-1', 'plan_clarification', first_answer)['duplicate'])
        second = self.pump()
        self.assertEqual(second['flow']['status'], 'waiting_user')
        self.assertNotEqual(second['step']['id'], first['step']['id'])
        self.assertEqual(len(self.host.calls), 4)
        second_answer = reply(cards[-1], 'om-second-question', 'Only the current owner view.')
        store('om-late', 'plan_clarification', {**first_answer, 'text': 'Another reply to the old question.'})
        store('om-answer-2', 'plan_clarification', second_answer)
        self.consumer = self.consumer_type(self.queue, self.host, on_wait=publish,
                                          verification=self.consumer.verification,
                                          check_verification=self.consumer.check_verification)
        self.consumer.current_binding = lambda: binding
        self.host.questions = []
        reviewed = self.pump()
        self.assertTrue(reviewed['flow']['attention']['release_ready'])
        self.assertEqual(len(self.host.calls), 6)
        self.assertTrue(all(call['readOnly'] for call in self.host.calls))
        history = reviewed['step']['request']['plan_clarifications']
        self.assertEqual([item['questions'] for item in history], [
            first['flow']['attention']['questions'], second['flow']['attention']['questions']])
        self.assertEqual([item['message_id'] for item in history], ['om-answer-1', 'om-answer-2'])
        self.assertEqual([item['parent_message_id'] for item in history], ['om-first-question', 'om-second-question'])
        for item in history:
            self.assertIn(item['text'], self.host.calls[-1]['prompt'])
        self.assertNotIn('ou-owner', self.host.calls[-1]['prompt'])
        self.assertNotIn('Another reply to the old question.', self.host.calls[-1]['prompt'])
        release = release_reply('按已审方案实现', cards[-1])
        self.assertEqual(release['decision_id'], reviewed['step']['id'])
        self.assertIn(self.item['title'], cards[-1]['header']['title']['content'])
        description = cards[-1]['body']['elements'][0]['text']
        self.assertEqual(description['tag'], 'plain_text')
        self.assertIn(reviewed['flow']['attention']['plan_hash'][:12], description['content'])
        self.assertIn('仅在现有所有者视图中展示这个字段。', description['content'])
        self.assertIn(second_answer['text'], description['content'])
        self.assertIn('2 条原卡答复', description['content'])
        self.assertNotIn('ou-owner', description['content'])
        store('om-stale-release', 'plan_release', {**release, 'decision_id': second['step']['id']})
        self.assertEqual(self.pump(1)['step']['id'], reviewed['step']['id'])
        store('om-release-current', 'plan_release', release)
        from unittest.mock import patch
        from control_everything.input_validation import ProfileError
        from control_everything.workspace.automation_human_decisions import apply_plan_releases
        from control_everything.workspace.native_progress import packed

        original = self.host.prepare_scope(reviewed['flow']['context']['input']['directory']['path'], 'worktree')
        replacement = {**original, 'runtimeId': 'restarted-runtime'}
        for key in ('environmentId', 'repoId', 'worktreeId', 'cwd'):
            with self.subTest(key=key), patch.object(self.host, 'prepare_scope', return_value={**replacement, key: 'different'}):
                self.assertEqual(apply_plan_releases(self.profile.store, self.consumer, binding), [])
                self.assertEqual(self.queue.get_step(reviewed['step']['id'])['kind'], 'plan_review')
        other = self.profile.store.save_item({'title': 'Other task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        event = self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'busy-before-rebind'})
        occupied = self.queue.claim(self.consumer.lease, event['id'])
        with patch.object(self.host, 'prepare_scope', return_value=replacement):
            self.assertEqual(apply_plan_releases(self.profile.store, self.consumer, binding), [])
            self.consumer.launch.prepare(self.consumer.lease, occupied['step'])
            released, = apply_plan_releases(self.profile.store, self.consumer, binding)
            self.assertEqual(released['request']['runtime_rebind']['reviewed_scope'], original)
            self.assertEqual(released['request']['runtime_rebind']['execution_scope'], replacement)
        # This competing fixture must not supply steps to the rest of this task's scheduler.
        with self.profile.store.connection() as db:
            db.execute("UPDATE automation_flows SET status='cancelled' WHERE id=?", (occupied['flow']['id'],))
        self.host.binding['runtimeId'] = replacement['runtimeId']
        result = self.pump(flow_id=reviewed['flow']['id'])
        self.assertEqual(result['flow']['status'], 'awaiting_acceptance')
        self.assertTrue(self.host.calls[-1]['prompt'].startswith('CODE_REVIEW'))
        self.assertEqual(len(self.verification_calls), 1)
        self.service.check_verification = self.consumer.check_verification
        item = self.profile.store.get_item(self.item['id'])
        approval = {'expected_revision':item['revision'], 'progress_revision':item['progress_revision'],
                    'delivery_id':item['current_delivery_id'], 'verdict':'approved', 'reason':'Checked delivery',
                    'confirmed':True, 'client_token':'accepted-rebound'}
        proof = released['request']['runtime_rebind']
        for changed in ({**proof, 'release_receipt': {**proof['release_receipt'], 'message_id':'foreign'}},
                        {**proof, 'execution_scope':original}, {**proof, 'reviewed_scope':replacement}):
            with self.profile.store.connection() as db:
                db.execute('UPDATE automation_steps SET request_json=? WHERE id=?',
                           (packed({**released['request'], 'runtime_rebind':changed}), released['id']))
            with self.assertRaisesRegex(ProfileError, 'automation_delivery_unverified'):
                self.service.review_task_delivery(self.item['id'], approval)
        with self.profile.store.connection() as db:
            db.execute('UPDATE automation_steps SET request_json=? WHERE id=?', (packed(released['request']), released['id']))
        self.service.review_task_delivery(self.item['id'], {**approval, 'verdict':'changes_requested',
                                          'reason':'Refine the same field', 'client_token':'repair-rebound'})
        repaired = self.pump(flow_id=reviewed['flow']['id'])
        self.assertEqual(repaired['flow']['status'], 'awaiting_acceptance')
        self.assertEqual(repaired['step']['request']['scope_origin_step_id'], released['id'])
        self.assertEqual(repaired['step']['request']['params']['runtimeId'], replacement['runtimeId'])
        item = self.profile.store.get_item(self.item['id'])
        self.service.review_task_delivery(self.item['id'], {**approval, 'expected_revision':item['revision'],
            'progress_revision':item['progress_revision'], 'delivery_id':item['current_delivery_id']})

    def test_plan_choice_resumes_only_the_current_decision_for_the_named_task(self):
        from control_everything.workspace.automation_human_decisions import apply_waiting_reply
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        from tests.backend.test_automation_queue import bind_actor, designate_actor

        self.host.kind = 'feature'
        self.configure_verification('raise SystemExit(1)')
        self.host.planner_decision = {'question': 'Which surface should change?', 'options': [
            {'id': 'existing', 'label': 'Keep existing surface', 'impact': 'Recommended: existing links keep working.'},
            {'id': 'separate', 'label': 'Add a separate surface', 'impact': 'New links require documentation.'},
        ]}
        cards = []
        self.consumer.on_wait = cards.append
        first = self.pump()
        self.assertEqual(first['flow']['status'], 'waiting_user')
        buttons = [element['value'] for element in cards[-1]['body']['elements'] if element['tag'] == 'button']
        original_choice, alternate = [value for value in buttons if 'choice_id' in value]
        self.assertEqual(buttons[-1]['reason'], 'human_decision_required')
        self.assertEqual(original_choice['task_id'], self.item['id'])
        self.assertEqual(cards[-1]['project_id'], self.project['id'])
        self.assertEqual(original_choice['decision_id'], first['step']['id'])
        self.assertEqual(alternate['choice_id'], 'separate')
        self.assertIn('New links require documentation.', json.dumps(cards[-1]))
        binding = {'hub_origin': 'https://hub.example.test', 'device_id': 'device', 'generation': 1,
                   'credential_revision': 1}
        self.consumer.current_binding = lambda: binding
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        bind_actor(self.profile.store, self.project['id'], 'ou-other')
        designate_actor(self.profile.store, self.item['id'], 'ou-owner')
        inbox = RemoteAutomationInbox(self.profile.store)

        def receive(message_id, choice, actor='ou-owner'):
            inbox.receive(binding, {'id': message_id, 'source': 'feishu:test', 'event_id': message_id,
                'lease_id': 'lease', 'lease_expires_at': 10, 'payload': {
                    'kind': 'feishu_plan_choice', 'project_id': self.project['id'], 'app_id': 'app',
                    'actor_open_id': actor, 'plan_choice': choice}})

        receive('om-unknown', {**original_choice, 'choice_id': 'bogus'})
        receive('om-other-task', {**original_choice, 'task_id': 'wrong'})
        receive('om-other-revision', {**original_choice,
                                     'requirement_revision': original_choice['requirement_revision'] + 1})
        receive('om-not-designated', original_choice, 'ou-other')
        self.assertEqual(self.pump()['step']['id'], first['step']['id'])
        receive('om-selected', original_choice)
        self.host.planner_decision = None
        self.host.verdict = 'discuss'
        self.host.decision = {'question': 'Who can use the existing surface?', 'options': [
            {'id': 'owners', 'label': 'Owners only', 'impact': 'Recommended: owners retain access.'},
            {'id': 'members', 'label': 'All members', 'impact': 'All project members gain access.'},
        ]}
        second = self.pump()
        next_choice = [element['value'] for element in cards[-1]['body']['elements'] if element['tag'] == 'button'][0]
        self.assertEqual(second['flow']['id'], first['flow']['id'])
        self.assertEqual(next_choice['requirement_revision'], original_choice['requirement_revision'])
        self.assertNotEqual(next_choice['decision_id'], original_choice['decision_id'])
        receive('om-stale-competing', alternate)
        self.assertEqual(self.pump()['step']['id'], second['step']['id'])
        with self.profile.store.connection() as connection:
            steps = [tuple(row) for row in connection.execute(
                'SELECT kind,request_json,binding_json FROM automation_steps ORDER BY ordinal')]
        self.assertEqual([row[0] for row in steps], ['prepare', 'plan', 'plan_review', 'plan', 'plan_review'])
        selected = json.loads(steps[3][1])['plan_choice']
        self.assertEqual(selected['actor_id'], 'ou-owner')
        self.assertEqual(selected['choice_id'], 'existing')
        self.assertEqual(selected['impact'], 'Recommended: existing links keep working.')
        self.assertIn(selected['impact'], self.host.calls[2]['prompt'])
        self.assertNotIn('ou-owner', self.host.calls[2]['prompt'])
        self.assertNotEqual(json.loads(steps[3][2])['providerSession']['id'],
                            json.loads(steps[4][2])['providerSession']['id'])
        # Resume a checkpoint written by the previous request shape.
        with self.profile.store.connection() as connection:
            for step_kind in ('plan', 'plan_review'):
                connection.execute("UPDATE automation_steps SET request_json=json_remove(request_json, "
                                   "'$.plan_choices', '$.plan_choice.question') "
                                   "WHERE kind=? AND ordinal>=3", (step_kind,))
        self.consumer = self.consumer_type(self.queue, self.host, on_wait=cards.append,
                                           verification=self.consumer.verification)
        self.consumer.current_binding = lambda: binding
        self.host.verdict, self.host.decision = 'approve', None
        receive('om-selected-second', next_choice)
        released = self.pump()
        self.assertTrue(released['flow']['attention']['release_ready'])
        history = released['step']['request']['plan_choices']
        self.assertEqual([answer['decision_id'] for answer in history],
                         [original_choice['decision_id'], next_choice['decision_id']])
        self.assertEqual([answer['choice_id'] for answer in history], ['existing', 'owners'])
        self.assertEqual([answer['actor_id'] for answer in history], ['ou-owner', 'ou-owner'])
        for call in self.host.calls[4:6]:
            self.assertTrue(all(answer['impact'] in call['prompt'] for answer in history))
        apply_waiting_reply(self.consumer, released['flow'], cards[-1]['body']['elements'][1]['value'], 'owner')
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'repair_budget_exhausted')
        with self.profile.store.connection() as connection:
            writes = [json.loads(row['request_json']) for row in connection.execute(
                "SELECT request_json FROM automation_steps WHERE kind='implement' ORDER BY ordinal")]
        self.assertEqual(len(writes), 3)
        for request in writes:
            self.assertEqual(request['plan_choices'], history)
            self.assertTrue(all(answer['impact'] in request['params']['prompt'] for answer in history))

    def test_implementation_choice_preserves_writes_and_repair_lineage(self):
        from pathlib import Path

        from control_everything.workspace.automation_human_decisions import apply_plan_choices, apply_waiting_reply
        from control_everything.workspace.automation_planning import IMPLEMENT_DECISION_MARKER
        from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
        from control_everything.workspace.native_progress import digest
        from tests.backend.test_automation_queue import bind_actor, designate_actor

        self.host.kind = 'feature'
        self.configure_verification(
            "from pathlib import Path; assert Path('input.txt').read_bytes().endswith(b' done')")
        self.service.check_verification = self.consumer.check_verification
        decision = IMPLEMENT_DECISION_MARKER + '\n' + json.dumps({'decision': {
            'question': 'Which internal implementation should we keep?',
            'options': [{'id': 'keep', 'label': 'Reuse the helper', 'impact': 'Smaller internal change'},
                        {'id': 'inline', 'label': 'Inline the logic', 'impact': 'One fewer internal call'}],
        }})
        original_create, original_observe = self.host.create, self.host.observe
        writes = []

        def create(params, **kwargs):
            if params['model'] == 'gpt-6.1-sol':
                path = Path(params['cwd']) / 'input.txt'
                with path.open('ab') as stream:
                    stream.write(b' partial' if len(writes) % 2 == 0 else b' done')
                writes.append(params)
            return original_create(params, **kwargs)

        def observe(binding, **kwargs):
            result = original_observe(binding, **kwargs)
            if self.host.calls[-1]['model'] == 'gpt-6.1-sol' and len(writes) % 2 == 1:
                result['status']['lastAssistantMessage'] = decision
            return result

        self.host.create, self.host.observe = create, observe
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        apply_waiting_reply(self.consumer, waiting['flow'], cards[-1]['body']['elements'][1]['value'], 'owner')
        first = self.pump()
        self.assertEqual((first['flow']['status'], first['flow']['phase']), ('waiting_user', 'implement'))
        self.assertEqual(first['step']['status'], 'completed')
        path = self.root / 'repo' / 'input.txt'
        self.assertTrue(path.read_bytes().endswith(b' partial'))
        self.assertEqual(self.verification_calls, [])
        self.assertIn(IMPLEMENT_DECISION_MARKER, writes[0]['prompt'])
        binding = {'hub_origin': 'https://hub.example.test', 'device_id': 'device', 'generation': 1, 'credential_revision': 1}
        self.consumer.current_binding = lambda: binding
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        designate_actor(self.profile.store, self.item['id'], 'ou-owner')
        inbox = RemoteAutomationInbox(self.profile.store)

        def receive(message_id, choice):
            inbox.receive(binding, {'id': message_id, 'source': 'feishu:test', 'event_id': message_id,
                'lease_id': 'lease', 'lease_expires_at': 10, 'payload': {
                    'kind': 'feishu_plan_choice', 'project_id': self.project['id'], 'app_id': 'app',
                    'actor_open_id': 'ou-owner', 'plan_choice': choice}})

        def latest_choice():
            return next(element['value'] for element in cards[-1]['body']['elements'] if element['tag'] == 'button')

        old_choice = latest_choice()
        receive('first-choice', old_choice)
        other = self.profile.store.save_item({'title': 'Concurrent task', 'project_id': self.project['id'],
            'provider_id': None, 'state': 'todo', 'session_key': None})
        event = self.service.enable_task_automation(other['id'], {**self.body, 'client_token': 'concurrent-choice'})
        occupied = self.queue.claim(self.consumer.lease, event['id'])['step']
        apply_plan_choices(self.profile.store, self.consumer, binding)
        with self.profile.store.connection() as connection:
            blocked = self.queue._view(connection, first['flow']['id'])
        self.assertEqual(blocked['step']['id'], first['step']['id'])
        self.assertEqual(blocked['flow']['status'], 'waiting_user')
        prepared = self.consumer.launch.prepare(self.consumer.lease, occupied)
        self.queue.wait(self.consumer.lease, prepared, 'waiting_external', 'prepare', {})
        flow_id = first['flow']['id']
        first_delivery = self.pump(flow_id=flow_id)
        self.assertEqual(first_delivery['flow']['status'], 'awaiting_acceptance')
        changes = cards[-1]['body']['elements'][2]['value']
        review = self.service.review_task_delivery(self.item['id'], {
            **{key: changes[key] for key in ('delivery_id', 'verdict', 'expected_revision', 'progress_revision')},
            'reason': 'Correct the implementation', 'confirmed': True, 'client_token': 'first-review',
        })['review']
        repair = self.pump(flow_id=flow_id)
        self.assertEqual((repair['flow']['status'], repair['flow']['phase']), ('waiting_user', 'implement'))
        self.assertTrue(path.read_bytes().endswith(b' partial done partial'))
        self.assertEqual(len(self.verification_calls), 1)
        self.assertIn(IMPLEMENT_DECISION_MARKER, writes[2]['prompt'])
        repair_choice = latest_choice()
        receive('stale-competing-choice', {**old_choice, 'choice_id': 'inline'})
        self.assertEqual(self.pump(flow_id=flow_id)['step']['id'], repair['step']['id'])
        receive('repair-choice', repair_choice)
        final = self.pump(flow_id=flow_id)
        self.assertEqual(final['flow']['id'], first['flow']['id'])
        self.assertEqual(final['flow']['status'], 'awaiting_acceptance')
        self.assertTrue(path.read_bytes().endswith(b' partial done partial done'))
        self.assertEqual(len(self.verification_calls), 2)
        self.assertEqual(len({(params['cwd'], params['worktreeId']) for params in writes}), 1)
        with self.profile.store.connection() as connection:
            implementation_ids = [row['id'] for row in connection.execute(
                "SELECT id FROM automation_steps WHERE kind='implement' ORDER BY ordinal")]
        original, continued, repair_original, repair_continued = map(self.queue.get_step, implementation_ids)
        self.assertEqual(original['id'], first['step']['id'])
        self.assertEqual(continued['request']['continuation_of']['step_id'], original['id'])
        self.assertEqual(repair_original['id'], repair['step']['id'])
        request = repair_continued['request']
        self.assertNotIn('repair_of', request)
        self.assertEqual(request['continuation_of']['repair_of']['review_id'], review['id'])
        self.assertEqual(request['plan_choice']['actor_id'], 'ou-owner')
        self.assertEqual(request['plan_choice']['choice_id'], 'keep')
        self.assertTrue(request['requires_code_review'])
        self.assertEqual(final['step']['kind'], 'code_review')
        verify = self.queue.get_step(final['step']['request']['verify_step_id'])
        for step in (verify, final['step']):
            self.assertEqual(step['request']['implement_step_id'], repair_continued['id'])
            self.assertEqual(step['request']['implement_hash'], digest(repair_continued['result']['text']))
        self.assertNotEqual(final['flow']['attention']['delivery_id'], changes['delivery_id'])

    def test_explicit_implementation_decision_errors_cannot_start_verification(self):
        from control_everything.workspace.automation_planning import IMPLEMENT_DECISION_MARKER

        self.configure_verification()
        original = self.host.observe

        def observe(binding, **kwargs):
            result = original(binding, **kwargs)
            if self.host.calls[-1]['model'] == 'gpt-6.1-sol':
                result['status']['lastAssistantMessage'] = IMPLEMENT_DECISION_MARKER + '\n{"decision":{}}'
            return result

        self.host.observe = observe
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual((result['flow']['status'], result['flow']['phase']), ('waiting_user', 'implement'))
        self.assertEqual(result['flow']['attention']['reason'], 'invalid_implementation_decision')
        self.assertNotIn('choice_id', cards[-1]['body']['elements'][1]['value'])
        self.assertFalse(self.verification_calls)

    def test_invalid_decision_does_not_generate_actionable_buttons(self):
        self.host.verdict = 'discuss'
        option = {'id': 'same', 'label': 'Same', 'impact': 'Same'}
        self.host.decision = {'question': 'Duplicate choices?', 'options': [option, option]}
        cards = []
        self.consumer.on_wait = cards.append
        final = self.pump()
        self.assertEqual(final['flow']['attention']['reason'], 'invalid_planning_result')
        self.assertFalse(any(element.get('value', {}).get('choice_id')
                             for card in cards for element in card['body']['elements']))

    def test_stored_release_starts_the_named_wait_once(self):
        self.host.kind = 'feature'
        self.configure_verification()
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        revision = cards[0]['body']['elements'][1]['value']['requirement_revision']
        self._store_release(waiting['flow']['id'], revision)
        from tests.backend.test_automation_queue import bind_actor, designate_actor
        bind_actor(self.profile.store, self.project['id'], 'ou-owner')
        designate_actor(self.profile.store, self.item['id'], 'ou-owner')
        with self.profile.store.connection() as connection:
            connection.execute("UPDATE automation_remote_inbox SET ack_state='acknowledged'")
        result = self.pump()
        self.assertEqual(result['flow']['status'], 'awaiting_acceptance', result['flow'])
        with self.profile.store.connection() as connection:
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(len(implements), 1)

    def test_stale_stored_release_does_not_start_implementation(self):
        self.host.kind = 'feature'
        self.configure_verification()
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        revision = cards[0]['body']['elements'][1]['value']['requirement_revision']
        calls = len(self.host.calls)
        self._store_release(waiting['flow']['id'], revision + 1)
        self.pump()
        with self.profile.store.connection() as connection:
            status = self.queue._view(connection, waiting['flow']['id'])['flow']['status']
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(status, 'waiting_user')
        self.assertEqual(implements, [])
        self.assertEqual(len(self.host.calls), calls)

    def test_actor_bound_to_another_project_does_not_release(self):
        from tests.backend.test_project_management import project_body
        from tests.backend.test_automation_queue import bind_actor
        self.host.kind = 'feature'
        self.configure_verification()
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        revision = cards[0]['body']['elements'][1]['value']['requirement_revision']
        other = self.profile.store.save_project(project_body(self.root / 'other'))
        bind_actor(self.profile.store, other['id'], 'ou-owner')
        calls = len(self.host.calls)
        self._store_release(waiting['flow']['id'], revision)
        self.pump()
        with self.profile.store.connection() as connection:
            status = self.queue._view(connection, waiting['flow']['id'])['flow']['status']
            implements = connection.execute("SELECT id FROM automation_steps WHERE kind='implement'").fetchall()
        self.assertEqual(status, 'waiting_user')
        self.assertEqual(implements, [])
        self.assertEqual(len(self.host.calls), calls)

    def test_discuss_does_not_dispatch_implementation(self):
        self.host.kind = 'feature'
        self.host.verdict = 'discuss'
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        self.assertEqual(waiting['flow']['status'], 'waiting_user')
        self.assertEqual(len(self.host.calls), 2)
        self.assertNotEqual(waiting['flow']['attention'].get('release_ready'), True)
        self.assertEqual(cards[0]['body']['elements'][1]['value']['reason'], 'human_decision_required')
        self.assertNotIn('choice', cards[0]['body']['elements'][1]['value'])
        calls = len(self.host.calls)
        self._store_release(waiting['flow']['id'], cards[0]['body']['elements'][1]['value']['requirement_revision'])
        self.pump()
        self.assertEqual(len(self.host.calls), calls)

    def configure_verification(self, program="print('verified')", timeout=3):
        import sys
        repo = self.root / 'repo'
        repo.mkdir(exist_ok=True)
        (repo / 'input.txt').write_bytes(b'tested version one')
        spec = {'argv': [sys.executable, '-B', '-c', program], 'source_files': ['input.txt'], 'timeout': timeout}
        with self.profile.store.connection() as connection:
            connection.execute('DELETE FROM automation_events WHERE id=?', (self.event['id'],))
        self.event = self.service.enable_task_automation(self.item['id'], {**self.body, 'verification': spec})
        self.verification_calls = []
        def verify(step, flow):
            from control_everything.execution.verification import run_verification
            output = self.profile.data_dir / 'automation-verification' / flow['id'] / step['id']
            self.verification_calls.append(step['id'])
            receipt = run_verification(**step['request']['verification'], cwd=step['request']['scope']['cwd'],
                output_dir=output, task_id=flow['task_id'], flow_id=flow['id'], step_id=step['id'])
            return {'receipt': receipt, 'output_dir': str(output)}
        def check(step, flow):
            from control_everything.execution.verification import read_verification_receipt
            output = self.profile.data_dir / 'automation-verification' / flow['id'] / step['id']
            spec = step['request']['verification']
            return {'receipt': read_verification_receipt(output_dir=output, argv=spec['argv'],
                cwd=step['request']['scope']['cwd'], task_id=flow['task_id'], flow_id=flow['id'],
                step_id=step['id'], source_files=spec['source_files']), 'output_dir': str(output)}
        self.consumer = self.consumer_type(self.queue, self.host, verification=verify, check_verification=check)
        return verify

    def test_verification_real_command_passes_and_binary_logs_are_persisted(self):
        self.configure_verification("import sys; sys.stdout.buffer.write(b'x'*90000); sys.stderr.buffer.write(b'y'*70000)")
        result = self.pump()
        self.assertEqual(result['step']['kind'], 'verify')
        self.assertEqual(result['step']['status'], 'completed')
        self.assertEqual(result['flow']['status'], 'awaiting_acceptance')
        receipt = result['step']['result']['receipt']
        self.assertEqual(receipt['exit_code'], 0)
        from pathlib import Path
        output = Path(result['step']['result']['output_dir'])
        self.assertEqual((output / 'stdout.log').read_bytes(), b'x' * 90000)
        self.assertEqual((output / 'stderr.log').read_bytes(), b'y' * 70000)
        self.assertEqual(self.verification_calls, [result['step']['id']])
        self.pump()
        self.assertEqual(len(self.verification_calls), 1)

    def test_restart_redelivers_same_acceptance_evidence_after_hub_receipt_loss(self):
        self.configure_verification()
        now = self.queue.clock()
        self.queue.clock = lambda: now
        first_attempts = []

        def lost_response(card):
            first_attempts.append(card)
            raise OSError('response lost')

        self.consumer.on_wait = lost_response
        result = self.pump()
        self.assertEqual(len(first_attempts), 1)
        card = first_attempts[0]
        description = card['body']['elements'][0]['content']
        self.assertIn(result['flow']['attention']['delivery_id'], description)
        self.assertIn('退出码为 0', description)
        self.assertIn('1 个登记输入', description)
        self.assertNotIn(str(self.root), description)
        self.assertEqual(card['project_id'], self.project['id'])
        self.assertIn(self.item['title'], card['header']['title']['content'])

        received = []
        def publish(card):
            received.append(card)
            return {'id': 'same-outbound', 'duplicate': True, 'state': 'sent'}

        self.consumer = self.consumer_type(self.queue, self.host, on_wait=publish)
        now += 31
        result = self.pump()
        self.assertEqual(received, first_attempts)
        self.assertNotIn('card_retry_at', result['flow']['attention'])
        self.assertEqual(len(self.verification_calls), 1)

    def test_one_failed_verification_repairs_once_then_can_pass(self):
        import sys
        self.configure_verification("print('verified')")
        original = self.consumer.verification
        calls = []
        def verify(step, flow):
            calls.append(step['id'])
            if len(calls) == 1:
                step = {**step, 'request': {**step['request'], 'verification': {
                    **step['request']['verification'], 'argv': [sys.executable, '-B', '-c', 'import sys; sys.exit(7)']}}}
            return original(step, flow)
        self.consumer.verification = verify
        result = self.pump()
        self.assertEqual(result['flow']['status'], 'awaiting_acceptance', result['flow'])
        self.assertEqual(len(calls), 2)
        with self.profile.store.connection() as connection:
            repairs = [json.loads(row['request_json']).get('repair_of') for row in connection.execute(
                "SELECT request_json FROM automation_steps WHERE kind='implement'")]
        self.assertEqual([item['round'] for item in repairs if item], [1])

    def test_verification_real_nonzero_overrides_model_passed_claim(self):
        self.configure_verification("import sys; print('FAILED'); sys.exit(7)")
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'repair_budget_exhausted')
        self.assertEqual(result['step']['result']['receipt']['exit_code'], 7)
        self.assertEqual(result['step']['status'], 'failed')
        with self.profile.store.connection() as connection:
            repairs = [json.loads(row['request_json']).get('repair_of') for row in connection.execute(
                "SELECT request_json FROM automation_steps WHERE kind='implement'")]
        self.assertEqual([item['round'] for item in repairs if item], [1, 2])

    def test_verification_source_identity_is_actual_tested_gap_version(self):
        import hashlib
        self.configure_verification()
        for _ in range(10):
            self.consumer.run_once()
        (self.root / 'repo/input.txt').write_bytes(b'version changed after implementation')
        result = self.pump()
        identity = result['step']['result']['receipt']['source_before']['input.txt']
        self.assertEqual(identity['sha256'], hashlib.sha256(b'version changed after implementation').hexdigest())
        self.assertFalse(result['step']['result']['receipt']['source_changed'])

    def test_unknown_verification_is_not_reexecuted_after_restart(self):
        verify = self.configure_verification()
        for _ in range(11):
            self.consumer.run_once()
        view = self.queue.claim(self.consumer.lease, self.event['id'])
        step = self.queue.record(self.consumer.lease, view['step'], 'dispatching')
        self.consumer = self.consumer_type(self.queue, self.host, verification=verify)
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['step']['id'], step['id'])
        self.assertEqual(result['step']['status'], 'unknown')
        self.assertEqual(result['flow']['attention']['reason'], 'verification_unknown')
        self.assertEqual(self.verification_calls, [])
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'verification_unknown')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('choice', value)
        self.assertNotIn('verdict', value)

    def test_verify_dispatch_rechecks_task_version(self):
        self.configure_verification()
        for _ in range(11):
            self.consumer.run_once()
        with self.profile.store.connection() as connection:
            connection.execute('UPDATE task_items SET revision=revision+1 WHERE id=?', (self.item['id'],))
        self.assertEqual(self.pump()['flow']['attention']['reason'], 'requirement_changed')
        self.assertEqual(self.verification_calls, [])

    def test_verify_renew_gap_change_waits_without_executing(self):
        self.configure_verification()
        for _ in range(11):
            self.consumer.run_once()
        renew = self.queue.renew
        def revoke(lease):
            self.change_project(archived=True)
            return renew(lease)
        self.queue.renew = revoke
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'project_unavailable')
        self.assertEqual(result['step']['status'], 'reserved')
        self.assertEqual(self.verification_calls, [])

    def test_verify_dispatch_rechecks_directory_binding(self):
        self.configure_verification()
        for _ in range(11):
            self.consumer.run_once()
        self.change_project()
        self.assertEqual(self.pump()['flow']['attention']['reason'], 'project_directory_changed')
        self.assertEqual(self.verification_calls, [])

    def test_actual_verification_timeout_remains_unknown_and_is_not_retried(self):
        self.configure_verification("import time; print('before timeout',flush=True); time.sleep(2)", timeout=.15)
        result = self.pump()
        self.assertEqual(result['step']['status'], 'unknown')
        self.assertEqual(result['flow']['attention']['reason'], 'verification_unknown')
        self.assertIsNone(result['step']['result']['receipt']['exit_code'])
        self.assertEqual(len(self.verification_calls), 1)
        self.assertEqual(result['step']['writes_project'], 1)

    def test_busy_project_does_not_reach_acceptance(self):
        from control_everything.input_validation import ProfileError
        self.configure_verification()
        for _ in range(12):
            self.consumer.run_once()
        def busy(*args, **kwargs):
            raise ProfileError('automation_project_busy')
        self.queue.publish_delivery = busy
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'automation_project_busy')
        self.assertNotEqual(result['flow']['status'], 'awaiting_acceptance')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'automation_project_busy')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('verdict', value)
        self.assertNotIn('choice', value)

    def test_unpublished_delivery_does_not_reach_acceptance(self):
        from control_everything.input_validation import ProfileError
        self.configure_verification()
        for _ in range(12):
            self.consumer.run_once()
        def refuse(*args, **kwargs):
            raise ProfileError('automation_delivery_unverified')
        self.queue.publish_delivery = refuse
        cards = []
        self.consumer.on_wait = cards.append
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'automation_delivery_unverified')
        self.assertNotEqual(result['flow']['status'], 'awaiting_acceptance')
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'automation_delivery_unverified')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('verdict', value)
        self.assertNotIn('choice', value)

    def test_missing_verification_callback_waits_without_execution(self):
        self.configure_verification()
        cards = []
        self.consumer.on_wait = cards.append
        self.consumer.verification = None
        result = self.pump()
        self.assertEqual(result['flow']['attention']['reason'], 'verification_callback_unavailable')
        self.assertEqual(self.verification_calls, [])
        value = cards[-1]['body']['elements'][1]['value']
        self.assertEqual(value['reason'], 'verification_callback_unavailable')
        self.assertEqual(value['flow_id'], result['flow']['id'])
        self.assertNotIn('argv', value)
        self.assertNotIn('choice', value)
        self.assertNotIn('verdict', value)

    def test_disk_receipt_recheck_rejects_wrong_identity_and_changed_log(self):
        from pathlib import Path
        from control_everything.execution.verification import read_verification_receipt
        self.configure_verification()
        result = self.pump()
        receipt = result['step']['result']['receipt']
        identity = {key: receipt[key] for key in ('argv', 'cwd', 'task_id', 'flow_id', 'step_id')}
        output = Path(result['step']['result']['output_dir'])
        self.assertEqual(read_verification_receipt(output_dir=output, **identity), receipt)
        with self.assertRaises(ValueError):
            read_verification_receipt(output_dir=output, **{**identity, 'task_id': 'other'})
        (output / 'stdout.log').write_bytes(b'changed evidence')
        with self.assertRaises(ValueError):
            read_verification_receipt(output_dir=output, **identity)

    def test_close_reports_timeout_while_sync_verifier_is_still_active(self):
        import threading
        from control_everything.workspace.automation_consumer import AutomationConsumerService
        verify = self.configure_verification()
        for _ in range(11):
            self.consumer.run_once()
        entered, unblock = threading.Event(), threading.Event()
        def blocked(step, flow):
            entered.set()
            unblock.wait(6)
            return verify(step, flow)
        self.consumer.verification = blocked
        service = AutomationConsumerService(self.consumer)
        service.start()
        try:
            self.assertTrue(entered.wait(1))
            with self.assertRaisesRegex(RuntimeError, 'automation_consumer_close_timeout'):
                service.close()
            self.assertTrue(service.thread.is_alive())
            self.assertIsNone(AutomationQueue(self.profile.store).acquire())
        finally:
            unblock.set()
            service.close()
        self.assertFalse(service.thread.is_alive())

    def test_verification_modifying_declared_input_is_failed(self):
        self.configure_verification("from pathlib import Path; p=Path('input.txt'); p.write_text(p.read_text()+'x')")
        result = self.pump()
        self.assertEqual(result['flow'].get('attention', {}).get('reason'), 'repair_budget_exhausted', result['flow'])
        self.assertTrue(result['step']['result']['receipt']['source_changed'])
