"""Round-trip workflow actions through the same business boundary as the desktop and Hub."""
import hashlib
import json
from unittest.mock import patch

from control_everything.http.automation_decision_routes import LocalPrincipal, WindowProofs
from control_everything.input_validation import ProfileError
from control_everything.workspace.automation_consumer import AutomationConsumer, AutomationConsumerService
from control_everything.workspace.automation_decision_channel import DecisionBridge
from control_everything.workspace.automation_decisions import Decision, current_decision, submit_decision
from control_everything.workspace.automation_flow import AutomationQueue
from control_everything.workspace.automation_identities import IdentityService
from control_everything.workspace.automation_planning import IMPLEMENT_DECISION_MARKER
from control_everything.workspace.automation_progress import task_workflow
from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
from control_everything.workspace.native_progress import digest
from tests.backend import test_automation_deliveries, test_automation_consumer
from tests.backend.test_automation_queue import AutomationQueueFixture, bind_actor, designate_actor


QUESTION = {'question':'Where?', 'options':[{'id':'left','label':'Left','impact':'More room'},
                                            {'id':'right','label':'Right','impact':'Wider view'}]}


class DecisionTests(AutomationQueueFixture):
    configure_verification = test_automation_consumer.ConsumerTests.configure_verification
    prepare = test_automation_deliveries.AutomationDeliveryTests.prepare

    def setUp(self):
        super().setUp()
        self.store = self.profile.store
        self.queue, self.host = AutomationQueue(self.store), test_automation_consumer.PlanningHost()
        self.task = self.item['id']
        self.consumer_type = AutomationConsumer
        self.consumer = AutomationConsumer(self.queue, self.host)
        self.worker = AutomationConsumerService(self.consumer)
        self.worker.consumer.review_service = self.service
        self.epoch = object()
        self.cards = []
        self.device = None
        self.bridge = DecisionBridge(self.service, self.worker, snapshot=lambda:self.device,
                                     refresh=lambda:self.device, publish=self.publish)
        self.windows = WindowProofs(self.bridge, lambda:self.epoch)
        self.bridge.window_check = self.windows.receive
        self.queue.decisions = self.bridge
        self.consumer.on_wait = self.publish
        self.local = LocalPrincipal(self.windows)

    def publish(self, envelope):
        self.cards.append(envelope)
        return {'id':'issued', 'state':'sent'}

    def named(self):
        self.actor = bind_actor(self.store, self.project['id'], 'owner')
        designate_actor(self.store, self.task, 'owner')
        route = dict(producer_id='father', channel_account_id='account', app_id='app', chat_id='chat',
                     project_id=self.project['id'], device_id='device', generation=1)
        self.device = dict(hub_origin='https://hub.example.test', device_id='device', generation=1,
                           credential_revision=1, routes=[dict(route,route_ref=digest(route))])
        self.ids = IdentityService(self.store, lambda:self.device)

    def pump(self, count=12):
        for _ in range(count):
            self.consumer.run_once()
        return self.current()

    def current(self, principal=None):
        with self.store.connection() as db:
            return current_decision(db, self.task, principal or self.local)

    def question(self):
        self.host.kind, self.host.verdict, self.host.decision = 'feature', 'discuss', QUESTION
        return self.pump()['ref']

    def send(self, ref, action, token='retry', principal=None, **kw):
        return submit_decision(principal or self.local, dict(ref=ref, confirmed=True, action=action,
                               client_token=token, **kw), consumer=self.consumer, service=self.service)

    def payload(self, card, action, event='click'):
        return {**self.device['routes'][0], **{k:card[k] for k in ('wait_ref','grant_ref','card_ref','purpose')},
                'kind':'feishu_window_check' if card['purpose']=='window-check' else 'feishu_decision',
                'actor_open_id':'owner', 'origin_message_id':'om_original', 'message_id':'om_original',
                'action':action, 'event_id':event}

    def deliver(self, payload):
        RemoteAutomationInbox(self.store).receive(self.device, {
            'id':payload['event_id'], 'source':'feishu:test', 'event_id':payload['event_id'],
            'lease_id':'lease','lease_expires_at':100,'payload':payload})
        self.consumer.run_once()

    def test_local_and_late_answer_submit_one_choice_and_bind_next_question(self):
        ref = self.question()
        self.assertEqual(self.current()['options'], QUESTION['options'])
        with self.store.connection() as db:
            flow = task_workflow(db, self.task)['flows'][0]
        self.assertEqual((ref['step_id'],ref['flow_revision']), (flow['step_id'],flow['flow_revision']))
        self.assertNotIn('grant_ref', json.dumps(flow))
        first = self.send(ref, 'choose', option_id='left')
        self.assertEqual(first['disposition'],'applied')
        self.assertEqual(self.send(ref,'choose',option_id='left')['disposition'],'replayed')
        with self.assertRaisesRegex(ProfileError,'decision_conflict'):
            self.send(ref,'choose',option_id='right')
        self.assertEqual(self.send(ref,'choose',token='other',option_id='right')['disposition'], 'handled')
        nxt = self.pump()['ref']
        self.assertEqual(nxt['flow_id'],ref['flow_id'])
        self.assertNotEqual(nxt['step_id'],ref['step_id'])
        self.assertNotEqual(nxt['wait_ref'],ref['wait_ref'])
        self.assertNotIn(ref['grant_ref'], json.dumps(self.host.calls))

    def test_replan_is_atomic_and_small_plan_waits_for_a_new_release(self):
        ref = self.question()
        with patch('control_everything.workspace.automation_decisions.touch', side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                self.send(ref,'other',text='new scope')
        self.assertEqual(ref, self.current()['ref'])
        self.host.kind, self.host.verdict, self.host.decision = 'small', 'approve', None
        result = self.send(ref,'other',text='new scope')
        self.assertEqual(self.send(ref,'other',text='new scope')['disposition'],'replayed')
        nxt = self.pump()['ref']
        self.assertEqual(nxt['kind'],'release')
        self.assertEqual(nxt['flow_id'],result['result_ref'])
        self.assertNotEqual(ref['flow_id'],nxt['flow_id'])
        self.assertEqual(len(self.host.calls),4)
        self.assertTrue(all('new scope' in c['prompt'] for c in self.host.calls[-2:]))
        with self.assertRaisesRegex(ProfileError,'decision_changed'):
            self.send(nxt,'other',token='forbidden',text='try')
        self.send(nxt,'release',token='approved',plan_hash=nxt['plan_hash'])
        self.pump(3)
        self.assertEqual(len(self.host.calls),5)
        self.assertNotIn('_decision',self.host.calls[-1]['prompt'])
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM automation_events WHERE flow_id IS NULL').fetchone()[0],0)
            self.assertEqual(db.execute('SELECT status FROM automation_flows WHERE id=?',(ref['flow_id'],)).fetchone()[0],
                             'cancelled')

    def test_implement_other_preserves_worktree_and_inherited_budget(self):
        observe = self.host.observe
        def question(*args, **kwargs):
            result = observe(*args, **kwargs)
            if self.host.calls[-1]['prompt'].startswith('IMPLEMENT'):
                result['status']['lastAssistantMessage'] = IMPLEMENT_DECISION_MARKER+'\n'+json.dumps({'decision':QUESTION})
            return result
        self.host.observe = question
        ref = self.pump(15)['ref']
        self.assertEqual(ref['kind'], 'implement_choice')
        with self.store.connection() as db:
            db.execute("""UPDATE automation_flows SET context_json=json_set(context_json,
                        '$.repairs_used',1,'$.plan_revisions_used',2) WHERE id=?""",(ref['flow_id'],))
        result = self.send(ref,'other',text='make this optional')
        with self.store.connection() as db:
            view = self.queue._view(db,result['result_ref'])
        self.assertEqual(view['step']['request']['params']['worktreeId'],'worktree')
        self.assertTrue(view['step']['request']['params']['readOnly'])
        self.assertEqual(view['step']['request']['plan_attempt'],2)
        self.assertEqual(view['flow']['context']['repairs_used'],1)
        self.assertEqual(self.pump()['kind'],'release')

    def test_implementation_choices_survive_repeated_replans_without_spending_repair_budget(self):
        observe = self.host.observe
        def question(*args, **kwargs):
            result = observe(*args, **kwargs)
            if self.host.calls[-1]['prompt'].startswith('IMPLEMENT'):
                prompt = dict(QUESTION, question='Placement ' + str(len(self.host.calls)))
                result['status']['lastAssistantMessage'] = IMPLEMENT_DECISION_MARKER+'\n'+json.dumps({'decision':prompt})
            return result
        self.host.observe = question
        self.host.questions = ['Confirmed behavior?']
        initial = self.pump()['ref']
        self.host.questions = []
        self.send(initial,'clarify',token='answer',text='Preserve retained filters')
        release = self.pump()['ref']
        self.send(release,'release',token='start',plan_hash=release['plan_hash'])
        ref = self.pump(4)['ref']
        with self.store.connection() as db:
            db.execute("""UPDATE automation_flows SET context_json=json_set(context_json,
                        '$.repairs_used',1,'$.plan_revisions_used',2) WHERE id=?""",(ref['flow_id'],))
        expected = []
        for index, option in enumerate(QUESTION['options']):
            expected.append(dict(question=self.current()['question'], label=option['label'], impact=option['impact']))
            self.send(ref, 'choose', token='choice'+str(index), option_id=option['id'])
            ref = self.pump(4)['ref']
        for token in ('first','second'):
            result = self.send(ref,'other',token=token,text='make this optional')
            with self.store.connection() as db:
                view = self.queue._view(db,result['result_ref'])
            request = view['step']['request']
            self.assertEqual(request.get('plan_choices'),expected)
            self.assertEqual(request.get('plan_clarifications'),
                             [{'questions':['Confirmed behavior?'],'text':'Preserve retained filters'}])
            self.assertEqual(request['plan_attempt'],2)
            self.assertEqual(view['flow']['context']['repairs_used'],1)
            self.assertNotIn(ref['grant_ref'],json.dumps(request))
            nxt = self.pump()['ref']
            self.assertEqual(nxt['kind'],'release')
            self.send(nxt,'release',token='release'+token,plan_hash=nxt['plan_hash'])
            ref = self.pump(4)['ref']
            self.assertEqual(ref['kind'],'implement_choice')
            for call in self.host.calls[-3:]:
                for choice in expected:
                    self.assertEqual(call['prompt'].count(choice['question']),1)
                self.assertEqual(call['prompt'].count('Preserve retained filters'),1)

    def test_release_reconnect_uses_the_original_write_id_after_an_offline_observation(self):
        self.named()
        self.host.kind = 'feature'
        ref = self.pump()['ref']
        device = self.device
        result = self.send(ref,'release',principal=self.ticket(ref),plan_hash=ref['plan_hash'])
        step = self.queue.get_step(result['result_ref'])
        self.device = None
        self.pump(2)
        self.assertEqual(self.queue.get_step(step['id'])['status'],'reserved')
        self.assertEqual(len(self.host.calls),2)
        self.device = device
        self.consumer.run_once()
        self.device = None
        self.pump(2)
        self.assertEqual(self.queue.get_step(step['id'])['status'],'completed')
        self.assertIn(self.event['id'],self.queue.pending_events())
        self.device = device
        self.pump(3)
        self.assertEqual([c['operationId'] for c in self.host.calls[2:]],[step['operation_id']])
        with self.store.connection() as db:
            self.assertEqual(self.queue._view(db,ref['flow_id'])['flow']['attention']['reason'],
                             'verification_not_configured')

    def test_route_loss_after_dispatch_cannot_restore_old_approval_when_route_returns(self):
        self.named()
        self.host.kind = 'feature'
        ref = self.pump()['ref']
        device = self.device
        result = self.send(ref,'release',principal=self.ticket(ref),plan_hash=ref['plan_hash'])
        self.consumer.run_once()
        self.device = dict(device,routes=[])
        self.consumer.run_once()
        self.device = device
        self.pump(2)
        with self.store.connection() as db:
            view = self.queue._view(db,ref['flow_id'])
        self.assertEqual(view['step']['id'],result['result_ref'])
        self.assertEqual(view['step']['status'],'completed')
        self.assertEqual(view['flow']['status'],'cancelled')
        self.assertEqual(view['flow']['attention']['reason'],'decision_authority_changed')

    def test_lost_create_reply_retains_writer_after_revocation(self):
        self.named()
        self.host.kind = 'feature'
        ref = self.pump()['ref']
        result = self.send(ref,'release',principal=self.ticket(ref),plan_hash=ref['plan_hash'])
        with patch.object(self.host,'create',side_effect=OSError) as create:
            self.consumer.run_once()
            self.ids.revoke(self.project['id'],self.actor)
            self.pump(3)
            create.assert_called_once()
        with self.store.connection() as db:
            view = self.queue._view(db,ref['flow_id'])
        self.assertEqual(view['step']['id'],result['result_ref'])
        self.assertEqual(view['step']['status'],'unknown')
        self.assertEqual(view['flow']['attention']['reason'],'decision_dispatch_unconfirmed')
        other = self.store.save_item({'title':'another','project_id':self.project['id'],
                                     'provider_id':None,'state':'todo','session_key':None})
        event = self.service.enable_task_automation(other['id'],dict(self.body,client_token='other'))
        self.assertIsNone(self.queue.claim(self.consumer.lease,event['id']))

    def test_offline_named_decision_pauses_reserved_step_and_observes_inflight(self):
        self.named()
        ref = self.question()
        device = self.device
        result = self.send(ref,'choose',principal=self.ticket(ref),option_id='left')
        step = self.queue.get_step(result['result_ref'])
        self.device = None
        self.pump(2)
        self.assertEqual(len(self.host.calls),2)
        self.assertEqual(self.queue.get_step(step['id'])['status'],'reserved')
        self.assertIn(self.event['id'], self.queue.pending_events())
        self.device = device
        self.consumer.run_once()
        self.assertEqual(self.host.calls[-1]['operationId'],step['operation_id'])
        self.device = None
        self.pump(3)
        self.assertEqual(self.queue.get_step(step['id'])['status'],'completed')
        self.assertEqual(len(self.host.calls),3)
        self.device = device
        nxt = self.pump()['ref']
        self.assertNotEqual(nxt['step_id'], ref['step_id'])
        self.assertEqual(len(self.host.calls),4)

    def test_revoked_implementation_is_observed_without_starting_followup(self):
        self.named()
        self.host.kind = 'feature'
        ref = self.pump()['ref']
        result = self.send(ref,'release',principal=self.ticket(ref),plan_hash=ref['plan_hash'])
        self.consumer.run_once()
        self.ids.revoke(self.project['id'], self.actor)
        self.pump(4)
        self.assertEqual(self.queue.get_step(result['result_ref'])['status'],'completed')
        with self.store.connection() as db:
            view = self.queue._view(db,ref['flow_id'])
        self.assertEqual(view['flow']['attention']['reason'],'decision_authority_changed')
        self.assertEqual(view['flow']['status'],'cancelled')
        self.assertEqual(len(self.host.calls),3)

    def test_revoked_undispatched_writer_releases_project_without_launch(self):
        self.named()
        self.host.kind = 'feature'
        ref = self.pump()['ref']
        result = self.send(ref,'release',principal=self.ticket(ref),plan_hash=ref['plan_hash'])
        self.ids.designate(self.project['id'],self.task,self.actor)
        self.device = None
        self.pump(3)
        self.assertEqual(self.queue.get_step(result['result_ref'])['status'],'cancelled')
        self.assertEqual(len(self.host.calls),2)

    def test_feature_release_card_shows_independently_checked_summary(self):
        self.named()
        self.host.kind = 'feature'
        ref = self.pump()['ref']
        elements = self.cards[-1]['card']['body']['elements']
        self.assertIn('仅在现有所有者视图中展示这个字段。',elements[0]['text']['content'])
        self.assertNotIn('Read code and verify.',json.dumps(elements))
        self.assertEqual(elements[1]['value'],dict(action='release',plan_hash=ref['plan_hash']))
        self.deliver(self.payload(self.cards[-1],elements[1]['value']))
        self.assertEqual(len(self.host.calls),3)

    def test_unchecked_summary_requires_desktop_even_for_an_authentic_feishu_actor(self):
        self.named()
        self.host.kind = 'feature'
        observe = self.host.observe
        def unchecked(*args, **kwargs):
            result = observe(*args, **kwargs)
            if self.host.calls[-1]['prompt'].startswith('PLAN_REVIEW'):
                data = json.loads(result['status']['lastAssistantMessage'])
                data['shareable_summary_checked'] = False
                result['status']['lastAssistantMessage'] = json.dumps(data)
            return result
        self.host.observe = unchecked
        ref = self.pump()['ref']
        card = self.cards[-1]
        elements = card['card']['body']['elements']
        self.assertEqual(len(elements),1)
        self.assertIn('桌面',elements[0]['text']['content'])
        self.assertNotIn('Read code and verify.',json.dumps(elements))
        self.deliver(self.payload(card,dict(action='release',plan_hash=ref['plan_hash'])))
        self.assertEqual(self.current()['ref'],ref)
        actor = self.ticket(ref)
        self.assertIn('Read code and verify.', self.current(actor)['question'])
        self.assertEqual(self.send(ref,'release',principal=actor,plan_hash=ref['plan_hash'])['disposition'],'applied')

    def test_registered_card_is_polled_by_reference_until_delivery_failure(self):
        self.named()
        now = self.queue.clock()
        self.queue.clock = lambda:now
        states = iter(('pending','leased','send_outcome_unknown'))
        def publish(envelope):
            self.cards.append(envelope)
            return {'id':'issued','state':next(states)}
        self.bridge.send = publish
        ref = self.question()
        card = self.cards[-1]
        for _ in range(3):
            now += 31
            self.consumer.run_once()
        expected = {k:card[k] for k in ('route_ref','card_ref','wait_ref','grant_ref')}
        self.assertEqual(self.cards[1:],[{'decision_status':expected}]*2)
        self.assertEqual(self.current()['ref'],ref)
        self.assertIn('飞书原卡发送结果未能确认',self.current()['reason'])
        self.assertEqual(self.current()['actions'],['identify'])

    def test_card_poll_keeps_frozen_offer_and_stops_when_attempts_are_exhausted(self):
        now = self.queue.clock()
        self.queue.clock = lambda:now
        self.bridge.send = lambda envelope: {'id':'issued','state':'pending'}
        ref = self.prepare_offer_fixture()
        calls = []
        def exhausted(body):
            calls.append(body)
            return {'id':'issued','state':'unavailable','reason':'send_attempts_exhausted'}
        self.bridge.send = exhausted
        with patch('control_everything.workspace.automation_decision_channel.prepare_acceptance_offer',
                   side_effect=AssertionError('must not repeat preflight')) as check:
            for _ in range(2):
                now += 31
                self.consumer.run_once()
            check.assert_not_called()
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0]['decision_status']['grant_ref'],ref['grant_ref'])
        with self.store.connection() as db:
            card = self.queue._view(db,ref['flow_id'])['flow']['attention']['_card']
        self.assertTrue(card['offered'])
        self.assertIn('发送次数已用尽',self.current()['reason'])
        self.assertIn('工作台 → 原事项 → 流程记录',self.current()['reason'])

    def test_clarification_is_not_release_and_terminal_wait_is_not_actionable(self):
        self.host.questions = ['What should change?']
        ref = self.pump()['ref']
        self.assertEqual(ref['kind'], 'clarify')
        with self.assertRaisesRegex(ProfileError,'decision_changed'):
            self.send(ref,'other',text='option')
        self.host.questions = []
        self.send(ref,'clarify',text='按已审方案实现')
        nxt = self.pump()['ref']
        self.assertEqual(nxt['kind'],'release')
        with self.store.connection() as db:
            db.execute("UPDATE automation_flows SET status='completed' WHERE id=?",(nxt['flow_id'],))
        with self.assertRaisesRegex(ProfileError,'decision_changed'):
            self.send(nxt,'release',token='next',plan_hash=nxt['plan_hash'])

    def test_verified_delivery_record_only_and_history(self):
        self.service.check_verification = self.prepare()
        ref = self.pump()['ref']
        self.assertEqual(ref['kind'],'acceptance')
        self.send(ref,'record')
        self.assertEqual(self.send(ref,'record')['disposition'],'replayed')
        self.assertEqual(self.store.get_item(self.task)['state'],'done')
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0],1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM automation_steps WHERE kind='integrate'").fetchone()[0],0)

    def test_old_local_review_cannot_replace_designated_acceptor(self):
        self.named()
        self.service.check_verification = self.prepare()
        ref = self.pump(2)['ref']
        body = {k:ref[k] for k in ('expected_revision','progress_revision','delivery_id')}
        body.update(verdict='approved', reason='local only', confirmed=True, client_token='legacy')
        with self.assertRaisesRegex(ProfileError, 'decision_forbidden'):
            self.service.review_task_delivery(self.task, body, local_request=True)
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0],0)

    def ticket(self, ref):
        proof = 'b'*64
        request = self.windows.begin(ref,hashlib.sha256(proof.encode()).hexdigest())
        card = self.cards[-1]
        body = dict(action='redeem',challenge_id=request['challenge_id'],window_proof=proof)
        self.assertEqual(self.windows.identity(self.task,body,None)[0],202)
        self.deliver(self.payload(card, card['card']['body']['elements'][1]['value'], 'window'))
        with self.assertRaises(ProfileError):
            self.windows.identity(self.task,{**body,'window_proof':'c'*64},None)
        _, result = self.windows.identity(self.task,body,None)
        with self.assertRaises(ProfileError):
            self.windows.identity(self.task,body,None)
        return LocalPrincipal(self.windows,result['ticket'])

    def test_desktop_first_and_late_hub_message(self):
        self.named()
        ref = self.question()
        self.assertEqual(self.current()['actions'],['identify'])
        self.assertEqual(self.current()['options'],[])
        card = self.cards[-1]
        with self.assertRaises(ProfileError):
            self.send(ref,'choose',option_id='left')
        verified = self.ticket(ref)
        self.send(ref,'choose',principal=verified,option_id='left')
        self.deliver(self.payload(card,{'action':'choose','option_id':'right'}))
        with self.store.connection() as db:
            rows = list(db.execute("SELECT request_json FROM automation_steps WHERE kind='plan' AND ordinal>2"))
        self.assertEqual(len(rows),1)
        self.assertEqual(json.loads(rows[0][0])['plan_choice']['choice_id'],'left')
        self.assertTrue(any(x.get('decision_update',{}).get('result_kind')=='choose_desktop_1' for x in self.cards))
        self.assertEqual(self.current(verified)['latest_result'],'桌面已选择「Left」')
        self.assertNotIn('Left',self.current()['latest_result'])

    def test_feishu_first_blocks_later_desktop_and_wrong_actor(self):
        self.named()
        ref = self.question()
        card = self.cards[-1]
        verified = self.ticket(ref)
        payload = self.payload(card,{'action':'choose','option_id':'right'})
        self.deliver(dict(payload, actor_open_id='stranger',event_id='invalid'))
        self.assertEqual(ref,self.current()['ref'])
        self.deliver(payload)
        late = self.send(ref,'choose',principal=verified,option_id='left')
        self.assertEqual(late['disposition'],'handled')
        self.assertEqual(late['latest_result'],'飞书已选择「Right」')
        self.assertEqual(self.current(verified)['latest_result'],late['latest_result'])
        self.assertNotIn('Right',self.current()['latest_result'])
        update = next(x['decision_update'] for x in self.cards if x.get('decision_update',{}).get('result_kind')
                      == 'choose_feishu_2')
        self.assertEqual(update['result_ref'],late['result_ref'])
        self.assertNotIn('Right',json.dumps(update))
        self.host.decision = dict(QUESTION,question='Second question?')
        nxt = self.pump()['ref']
        self.assertNotEqual(nxt['step_id'],ref['step_id'])
        self.assertEqual(self.current(verified)['actions'],['identify'])
        with self.store.connection() as db:
            result = Decision(verified, dict(ref=ref,client_token='request')).lookup(db,status=True)
            self.assertEqual(result,late)
            with self.assertRaisesRegex(ProfileError,'decision_forbidden'):
                Decision(verified, dict(ref=nxt,client_token='request')).lookup(db,status=True)
            for principal, stale in ((self.local,ref),(verified,dict(ref,grant_ref='other'))):
                with self.assertRaisesRegex(ProfileError,'decision_forbidden'):
                    Decision(principal, dict(ref=stale,client_token='request')).lookup(db,status=True)
        self.ids.revoke(self.project['id'], self.actor)
        self.assertNotIn('Right',self.current(verified)['latest_result'])
        with self.store.connection() as db:
            with self.assertRaisesRegex(ProfileError,'decision_forbidden'):
                Decision(verified, dict(ref=ref,client_token='request')).lookup(db,status=True)

    def test_choice_label_comes_only_from_the_server_and_never_from_a_late_vote(self):
        self.named()
        self.host.kind, self.host.verdict = 'feature', 'discuss'
        self.host.decision = dict(QUESTION,options=[
            dict(QUESTION['options'][0],label='先做晨报'),
            dict(QUESTION['options'][1],label='先做晚刊')])
        ref = self.pump()['ref']
        card = self.cards[-1]
        verified = self.ticket(ref)
        self.deliver(self.payload(card,dict(action='choose',option_id='left')))
        late = self.send(ref,'choose',principal=verified,option_id='right')
        self.assertEqual(late['latest_result'],'飞书已选择「先做晨报」')
        self.assertEqual(self.current(verified)['latest_result'],late['latest_result'])
        with self.store.connection() as db:
            db.execute("""UPDATE automation_steps SET request_json=json_remove(request_json,'$.plan_choice.label')
                       WHERE id=?""",(late['result_ref'],))
        self.assertEqual(self.current(verified)['latest_result'],'已选择方案，历史记录无法核实具体选项。')

    def test_other_only_exposes_source_and_action_never_free_text(self):
        ref = self.question()
        self.send(ref,'other',text='Private requirement')
        self.assertEqual(self.current()['latest_result'],'桌面已提交新要求，重新规划')
        self.assertNotIn('Private requirement',json.dumps(self.current()))

    def test_concurrent_opposite_choices_share_one_receipt_and_one_visible_label(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier, current_thread
        from control_everything.workspace.automation_decision_channel import ChannelPrincipal
        self.named()
        ref = self.question()
        card = self.cards[-1]
        desktop = self.ticket(ref)
        remote = ChannelPrincipal(self.bridge,self.payload(card,dict(action='choose',option_id='left')),self.device)
        queued = Barrier(3, timeout=5)
        def submit(who, choice):
            return self.worker.decide(who,dict(ref=ref,confirmed=True,action='choose',option_id=choice,
                                               client_token=choice))
        with patch.object(self.worker,'thread',current_thread()), patch.object(self.worker,'wake',queued.wait):
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(submit,desktop,'right'),pool.submit(submit,remote,'left')]
                queued.wait()
                self.worker.drain_commands()
                results = [future.result() for future in futures]
        self.assertCountEqual([r['disposition'] for r in results],['applied','handled'])
        self.assertEqual(results[0]['result_ref'],results[1]['result_ref'])
        expected = '桌面已选择「Right」' if results[0]['disposition']=='applied' else '飞书已选择「Left」'
        self.assertEqual([r['latest_result'] for r in results],[expected,expected])
        self.assertEqual(self.current(desktop)['latest_result'],expected)
        with self.store.connection() as db:
            self.assertEqual(db.execute("""SELECT COUNT(*) FROM automation_steps
                WHERE json_extract(request_json,'$._decision.grant.wait_ref')=?""",(ref['wait_ref'],)).fetchone()[0],1)
        self.consumer.run_once()
        update = next(card['decision_update'] for card in self.cards if
                      card.get('decision_update',{}).get('result_kind','').startswith('choose'))
        self.assertEqual(update['result_kind'],'choose_desktop_2' if results[0]['disposition']=='applied'
                         else 'choose_feishu_1')
        self.assertEqual(update['result_ref'],results[0]['result_ref'])

    def test_window_poll_after_feishu_answer_returns_only_original_result_before_and_after_next_wait(self):
        from email.message import Message
        from types import SimpleNamespace
        from control_everything.http.automation_decision_routes import _request
        self.named()
        ref = self.question()
        card = self.cards[-1]
        desktop = self.ticket(ref)
        handler = SimpleNamespace(server=SimpleNamespace(workspace=self.service,decision_windows=self.windows),
                                  headers=Message())
        handler.headers['X-CE-Decision-Session'] = desktop.session
        def poll():
            return _request(handler,self.task,None,False)
        self.assertEqual(poll()[1]['ref'],ref)
        self.deliver(self.payload(card,dict(action='choose',option_id='left')))
        expected = dict(ref=None,kind='none',question='',options=[],actions=[],reason=None,
                        latest_result='飞书已选择「Left」',
                        prior_ref={k:ref[k] for k in ('task_id','wait_ref','grant_ref')})
        self.assertEqual(poll(),(200,expected))
        self.host.decision = dict(QUESTION,question='Never disclose the new question')
        nxt = self.pump()['ref']
        self.assertNotEqual(nxt['wait_ref'],ref['wait_ref'])
        self.assertEqual(poll(),(200,expected))
        epoch = self.epoch
        self.epoch = None
        with self.assertRaisesRegex(ProfileError,'decision_forbidden'):
            poll()
        self.epoch = epoch
        self.ids.designate(self.project['id'],self.task,self.actor)
        with self.assertRaisesRegex(ProfileError,'decision_forbidden'):
            poll()

    def test_old_ticket_and_card_fail_after_reassignment_same_actor_and_revocation(self):
        self.named()
        ref = self.question()
        card = self.cards[-1]
        verified = self.ticket(ref)
        other = bind_actor(self.store,self.project['id'],'another')
        for who in (other,self.actor,self.actor):
            self.ids.designate(self.project['id'],self.task,who)
        current = self.current()['ref']
        self.assertEqual(current['wait_ref'],ref['wait_ref'])
        self.assertNotEqual(current['grant_ref'],ref['grant_ref'])
        with self.assertRaises(ProfileError):
            self.send(current,'choose',principal=verified,option_id='left')
        self.deliver(self.payload(card,{'action':'choose','option_id':'right'}))
        self.assertEqual(current,self.current()['ref'])
        self.ids.revoke(self.project['id'], self.actor)
        self.assertEqual(self.current()['actions'], [])

    def test_device_route_and_login_epoch_rechecked(self):
        self.named()
        ref = self.question()
        verified = self.ticket(ref)
        self.assertIn('choose', self.current(verified)['actions'])
        original = self.device
        self.device = dict(original,routes=[])
        self.assertEqual(self.current(verified)['actions'],[])
        self.device = original
        self.epoch = object()
        with self.assertRaises(ProfileError):
            self.send(ref,'choose',principal=verified,option_id='left')

    def test_feishu_other_is_bound_to_the_original_wait(self):
        self.named()
        ref = self.question()
        card = self.cards[-1]
        payload = self.payload(card,{'action':'plan_other','text':'保留旧数据'},event='reply')
        payload.update(message_id='reply', reply_id='reply', parent_message_id='om_original')
        self.deliver(dict(payload,parent_message_id='foreign',event_id='invalid'))
        self.assertEqual(self.current()['ref'], ref)
        self.host.kind, self.host.verdict, self.host.decision = 'small', 'approve', None
        self.deliver(payload)
        nxt = self.pump()['ref']
        self.assertNotEqual(nxt['flow_id'],ref['flow_id'])
        self.assertEqual(nxt['kind'],'release')
        self.assertIn('保留旧数据',self.host.calls[-1]['prompt'])
        card = next(c for c in self.cards if c.get('purpose') == 'release')
        self.assertIn('仅在现有所有者视图中展示这个字段。',card['card']['body']['elements'][0]['text']['content'])
        self.assertEqual(card['card']['body']['elements'][1]['value'],dict(action='release',plan_hash=nxt['plan_hash']))
        self.assertNotIn('保留旧数据',json.dumps(card,ensure_ascii=False))

    def test_observed_route_loss_cannot_reactivate_old_buttons(self):
        self.named()
        original = self.device
        old = self.question()
        card = self.cards[-1]
        verified = self.ticket(old)
        self.device = dict(original,routes=[])
        self.consumer.run_once()
        self.device = original
        self.deliver(self.payload(card,{'action':'choose','option_id':'right'}))
        self.assertNotEqual(self.current()['ref']['grant_ref'], old['grant_ref'])
        self.assertEqual(self.current()['actions'], [])
        with self.assertRaises(ProfileError):
            self.send(old,'choose',principal=verified,option_id='left')
        self.ids.designate(self.project['id'],self.task,self.actor)
        self.assertEqual(self.current()['actions'],['identify'])

    def test_rollback_oversize_and_replaced_scope_are_non_destructive(self):
        ref = self.question()
        with patch.object(self.host,'prepare_scope',return_value={'worktreeId':'another'}):
            with self.assertRaisesRegex(ProfileError,'automation_step_changed'):
                self.send(ref,'other',text='new')
        with self.assertRaisesRegex(ProfileError,'invalid_brief'):
            self.send(ref,'other',text='X'*20001)
        self.assertEqual(ref,self.current()['ref'])
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM automation_events').fetchone()[0],1)

    def test_late_publication_cannot_overwrite_rotated_grant(self):
        self.named()
        old = self.question()
        with self.store.connection() as db:
            flow = self.queue._view(db,old['flow_id'])['flow']
        self.ids.designate(self.project['id'],self.task,self.actor)
        self.queue.record_card_attempt(self.consumer.lease,flow,{'id':'old','state':'sent'})
        current = self.queue.pending_card()['flow']
        self.assertNotEqual(old['grant_ref'],current['attention']['_grant']['grant_ref'])
        self.assertNotIn('_card',current['attention'])
        self.consumer.run_once()
        self.assertTrue(any(c.get('decision_update',{}).get('result_kind')=='revoked' for c in self.cards))

    def prepare_offer_fixture(self):
        from tests.backend.test_automation_integration_targets import IntegrationTargetTests
        self.named()
        self.configure_verification = lambda: IntegrationTargetTests.configure_verification(self)
        self.service.check_verification = self.prepare()
        self.consumer.on_wait = self.publish
        self.service.integration_preflight = lambda source,target: 'a'*40
        self.configuration = {
            'directory_id': self.event['payload']['directory']['binding_id'],
            'verification': self.event['payload']['request']['verification'],
            'confirmed': True,
            'integration': {'repository_path':str(self.root/'repo'), 'target_worktree_path':str(self.root/'target'),
                           'candidate_worktree_path':str(self.root/'candidate'), 'remote_name':'origin',
                           'remote_url':str(self.root/'isolated.git')}}
        self.service.set_project_automation_verification(self.project['id'],self.configuration)
        return self.pump(2)['ref']

    def test_offer_rechecks_window_and_rejects_changed_target(self):
        from control_everything.workspace.automation_decisions import preflight
        ref = self.prepare_offer_fixture()
        verified = self.ticket(ref)
        offer = preflight(self.service,verified,ref)
        self.assertEqual(offer['effect'],'push_after_retest')
        self.assertEqual(offer['repository'],'isolated')
        self.assertEqual(offer['branch'],'develop')
        self.service.integration_preflight = lambda *_: 'b'*40
        with self.assertRaisesRegex(ProfileError,'integration_offer_changed'):
            self.send(ref,'integrate',offer_id=offer['offer_id'],principal=verified)
        def sign_out(*_):
            self.epoch = None
            return 'a'*40
        self.service.integration_preflight = sign_out
        with self.assertRaisesRegex(ProfileError,'decision_forbidden'):
            self.send(ref,'integrate',offer_id=offer['offer_id'],principal=verified)
        self.assertEqual(self.store.get_item(self.task)['state'],'review')

    def test_integration_after_record_requires_a_separate_fresh_feishu_decision(self):
        from control_everything.workspace.automation_delivery_reviews import prepare_integration_card
        ref = self.prepare_offer_fixture()
        old_card = self.cards[-1]
        self.send(ref,'record',principal=self.ticket(ref))
        item = self.store.get_item(self.task)
        body = dict(confirmed=True,delivery_id=ref['delivery_id'],expected_revision=item['revision'],
                    progress_revision=item['progress_revision'])
        _, card = prepare_integration_card(self.service,self.task,body,bridge=self.bridge)
        self.assertNotEqual(card['wait_ref'],old_card['wait_ref'])
        self.assertEqual(prepare_integration_card(self.service,self.task,body,bridge=self.bridge)[1],card)
        self.deliver(self.payload(old_card,old_card['card']['body']['elements'][-1]['value'],'old-click'))
        with self.store.connection() as db:
            flow = self.queue._view(db,ref['flow_id'])['flow']
            self.assertEqual(flow['status'],'completed')
            self.assertEqual(db.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0],1)
        self.deliver(self.payload(card,card['card']['body']['elements'][-1]['value']))
        with self.store.connection() as db:
            flow = self.queue._view(db,ref['flow_id'])['flow']
            self.assertEqual(flow['phase'],'integration')
            self.assertEqual(db.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0],2)
        step = self.queue.reserve_integration(self.consumer.lease,flow['id'],flow['revision'])
        self.ids.revoke(self.project['id'],self.actor)
        with self.assertRaisesRegex(ProfileError,'automation_step_changed'):
            self.queue.check_current(self.consumer.lease,step)

    def test_concurrent_approval_and_rejection_never_both_apply(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        from control_everything.workspace.automation_decision_channel import ChannelPrincipal
        ref = self.prepare_offer_fixture()
        card = self.cards[-1]
        verified = self.ticket(ref)
        remote = ChannelPrincipal(self.bridge,self.payload(card,{'action':'record'}),self.device)
        barrier = Barrier(2)
        check = self.service.check_verification
        def raced(*args):
            result = check(*args)
            barrier.wait(timeout=5)
            return result
        self.service.check_verification = raced
        def answer(who):
            try:
                if who == 'local':
                    return self.send(ref,'rejected',principal=verified,reason='Incomplete')['disposition']
                return self.send(ref,'record',principal=remote)['disposition']
            except ProfileError as error:
                self.assertEqual(error.status,409)
                return 'conflict'
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(answer,('local','remote')))
        self.assertEqual(sorted(results),['applied','conflict'])
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0],1)
