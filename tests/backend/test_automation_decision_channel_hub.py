"""Exercise the control and producer HTTP boundaries with synthetic Feishu messages."""
from datetime import datetime, timezone
import json
from unittest import TestCase
from unittest.mock import patch

from control_everything.integrations.remote_hub.automation_producer import AutomationProducers
from control_everything.workspace.automation_decision_channel import button, envelope, workflow_card
from control_everything.workspace.native_progress import digest
from . import test_automation_producer_http as producer, test_remote_connector as connector


CARD = '/remote/desktop/automation/card'
OUT = '/remote/producer/automation/outbound/'
VERSION = 'control-everything.decision.v2'


class DecisionTransport(TestCase):
    request = producer.AutomationProducerHTTPTests.request
    stop = producer.AutomationProducerHTTPTests.stop

    def setUp(self):
        producer.AutomationProducerHTTPTests.setUp(self)
        self.now = self.hub.store.clock()
        self.hub.store.clock = lambda: self.now
        self.context = {k: v for k, v in self.config.items() if k != 'token_sha256'}
        self.route = {k: self.context[k] for k in ('producer_id', 'app_id', 'channel_account_id', 'chat_id')}
        self.route['protocol'] = VERSION
        self.grant = {'wait_ref': 'wait1', 'grant_ref': 'grant1', 'route_ref': digest(self.context)}
        self.card = envelope(self.grant, 'plan_choice', '计划', '选一项', [
            button('做 A', 'choose', option_id='a'), button('做 B', 'choose', option_id='b')])
        self.event = {k: self.body[k] for k in ('producer_id', 'event_id', 'actor_open_id', 'chat_id')}
        self.event.update(message_id='om_original')
        seed = self.request(producer.CLAIM)[1]['message']
        self.assertEqual(seed['id'], self.received['id'])
        self.call(producer.ACK, {'message_id': seed['id'], 'lease_id': seed['lease_id']}, desktop=True)

    def call(self, path, body, expected=200, *, desktop=False):
        status, value, _ = self.request(path, body, token=self.token if desktop else self.producer_token)
        self.assertEqual(status, expected, value)
        return value

    def publish(self, card=None, expected=200):
        return self.call(CARD, card or self.card, expected, desktop=True)

    def close(self, result='choose', ref='result1', expected=200, **kwargs):
        values = {k: self.card[k] for k in ('wait_ref', 'grant_ref', 'card_ref')}
        values.update(result_kind=result, result_ref=ref)
        values.update(kwargs)
        return self.publish({'decision_update': values}, expected)

    def claim(self):
        return self.call(OUT + 'claim', self.route)

    def status(self, expected=200, **more):
        refs = {k: self.card[k] for k in ('wait_ref', 'grant_ref', 'card_ref', 'route_ref')}
        return self.publish({'decision_status': dict(refs, **more)}, expected)

    def ledger(self):
        with self.hub.store.transaction() as db:
            return [dict(row) for row in db.execute('SELECT * FROM automation_outbound_cards ORDER BY rowid')]

    def test_release_notice_requires_desktop_and_can_be_closed_after_desktop_confirmation(self):
        grant = dict(self.grant, ref={'kind': 'release', 'plan_hash': 'private-plan-hash'})
        flow = {'task_id': 'work-item', 'attention': {'_grant': grant}}
        self.card = workflow_card(flow)
        self.publish()
        notice = self.claim()
        elements = notice['card']['body']['elements']
        self.assertEqual(len(elements), 1)
        self.assertIn('工作台', elements[0]['text']['content'])
        self.assertNotIn('private-plan-hash', json.dumps(elements))
        self.mark(notice)
        fabricated = digest([self.card['card_ref'], {'action': 'release', 'plan_hash': 'private-plan-hash'}])
        self.call(producer.RECEIVE, dict(self.event, decision_v2={
            'namespace': VERSION, 'button_ref': fabricated}), 409)
        self.call(producer.RECEIVE, dict(self.event, event_id='om_answer', message_id='om_answer',
                  reply_v2={'parent_message_id': 'om_original', 'text': '按已审方案实现'}), 400)
        self.assertIsNone(self.request(producer.CLAIM)[1]['message'])
        self.close('release')
        edit = self.claim()
        self.assertEqual(edit['update_message_id'], 'om_original')
        self.assertIn('已确认', edit['card']['body']['elements'][0]['text']['content'])
        self.mark(edit)
        self.assertEqual(self.close('release')['state'], 'sent')
        self.assertIsNone(self.claim()['card'])
        for purpose in ('plan_choice', 'implement_choice', 'acceptance'):
            self.publish(envelope(self.grant, purpose, '提示', '无动作', []), 400)

    def test_original_status_is_scoped_and_never_releases_or_rebuilds_a_card(self):
        missing = {'id': None, 'state': 'unavailable', 'reason': 'card_not_found'}
        self.assertEqual(self.status(), missing)
        self.assertEqual(self.ledger(), [])
        issued = self.publish()
        saved = self.ledger()
        self.assertEqual(self.status(), {'id': issued['id'], 'state': 'pending'})
        for key in ('grant_ref', 'card_ref', 'wait_ref', 'route_ref'):
            self.assertEqual(self.status(**{key: 'another'}), missing)
        self.status(400, card={})
        self.status(400, route_ref=None)
        self.call(CARD, {'decision_status': self.grant}, 401)
        self.assertEqual(self.ledger(), saved)
        for _ in range(5):
            row = self.claim()
            self.assertEqual(row['id'], issued['id'])
            self.assertEqual(self.status(), {'id': row['id'], 'state': 'leased'})
            self.now += 61
        saved = self.ledger()
        exhausted = {'id': issued['id'], 'state': 'unavailable', 'reason': 'send_attempts_exhausted'}
        self.assertEqual(self.status(), exhausted)
        self.assertEqual(self.ledger(), saved)
        self.assertIsNone(self.claim()['card'])
        self.assertEqual(self.status(), exhausted)
        self.mark(row)
        self.assertEqual(self.status(), {'id': issued['id'], 'state': 'sent'})
        self.assertEqual(len(self.ledger()), 1)
        self.assertIsNone(self.request(producer.CLAIM)[1]['message'])
        self.hub.automation_producers = AutomationProducers([dict(self.config, app_id='other')])
        self.assertEqual(self.status(), dict(missing, reason='route_changed'))

    def test_expired_create_dedup_is_unknown_even_before_the_producer_returns(self):
        self.publish()
        row = self.claim()
        self.now += 3600
        saved = self.ledger()
        self.assertEqual(self.status(), {'id': row['id'], 'state': 'send_outcome_unknown',
                                         'reason': 'send_outcome_unknown'})
        self.assertEqual(self.ledger(), saved)
        self.assertIsNone(self.claim()['card'])
        self.mark(row)
        self.assertEqual(self.status()['state'], 'sent')

    def mark(self, claimed, message='om_original', expected=200):
        data = {k: claimed[k] for k in ('id', 'lease_id')}
        return self.call(OUT + 'sent', dict(data, message_id=message,
                         producer_id=self.context['producer_id']), expected)

    def test_versioned_claim_callback_and_lost_receipt_after_close(self):
        new = self.publish()
        self.assertEqual(self.publish()['id'], new['id'])
        self.assertEqual(self.call(OUT + 'claim', {'producer_id': 'producer-a'}), {'card': None})
        self.call(OUT + 'claim', dict(self.route, protocol='other'), 400)
        self.call(OUT + 'claim', dict(self.route, channel_account_id='other'), 403)
        row = self.claim()
        self.assertEqual(row['id'], new['id'])
        for name in ('route_ref', 'wait_ref', 'grant_ref', 'card_ref', 'option_id', 'token_sha256'):
            self.assertNotIn(name, json.dumps(row))
        value = row['card']['body']['elements'][2]['value']
        click = dict(self.event, decision_v2=value)
        self.call(producer.RECEIVE, click, 409)
        self.mark(row)
        self.mark(row)
        self.mark(row, 'om_changed', 409)
        self.call(producer.RECEIVE, dict(click, actor='fake'), 400)
        self.call(producer.RECEIVE, dict(click, decision_v2=dict(value, option_id='a')), 400)
        self.call(producer.RECEIVE, dict(click, decision_v2=dict(value, button_ref='foreign')), 409)
        self.call(producer.RECEIVE, dict(click, chat_id='other'), 403)
        result = self.call(producer.RECEIVE, click)
        msg = self.request(producer.CLAIM)[1]['message']['payload']
        self.assertEqual(msg['kind'], 'feishu_decision')
        self.assertEqual(msg['action'], {'action': 'choose', 'option_id': 'b'})
        for k, v in {**self.context, **self.grant, **self.event}.items():
            self.assertEqual(msg[k], v)
        self.assertEqual(msg['origin_message_id'], 'om_original')
        self.close()
        self.assertEqual(self.call(producer.RECEIVE, click)['id'], result['id'])
        self.call(producer.RECEIVE, dict(click, event_id='late'), 409)
        self.call(producer.RECEIVE, dict(click, actor_open_id='wrong'), 409)
        self.assertIsNone(self.request(producer.CLAIM)[1]['message'])

    def test_reply_id_parent_and_purpose_are_independent(self):
        self.publish()
        row = self.claim()
        lookup = dict(self.route, message_id='om_original')
        self.call(OUT + 'lookup', lookup, 409)
        self.mark(row)
        self.assertEqual(self.call(OUT + 'lookup', {'producer_id': 'producer-a',
                         'message_id': 'om_original'}), {'card': None})
        self.assertEqual(self.call(OUT + 'lookup', lookup),
                         {'protocol': VERSION, 'purpose': 'plan_choice', 'closed': False})
        data = dict(self.event, message_id='om_reply', event_id='om_reply')
        def reply(text, status):
            return self.call(producer.RECEIVE, dict(data, reply_v2={
                'parent_message_id': 'om_original', 'text': text}), status)
        for invalid in ('普通对话', '其他 +  ', '其他 + ' + '字' * 2000):
            reply(invalid, 400)
        reply('其他 + 不改原文', 200)
        reply('其他 + 同一消息不同内容', 409)
        msg = self.request(producer.CLAIM)[1]['message']['payload']
        self.assertEqual(msg['action'], {'action': 'plan_other', 'text': '不改原文'})
        self.assertEqual([msg[k] for k in ('event_id', 'message_id', 'reply_id')], ['om_reply'] * 3)
        self.assertEqual([msg[k] for k in ('origin_message_id', 'parent_message_id')], ['om_original'] * 2)
        self.close('other')
        self.assertTrue(self.call(OUT + 'lookup', lookup)['closed'])

    def test_clarification_does_not_grant_another_action(self):
        self.card = envelope(self.grant, 'clarify', '澄清', '请答复', [])
        self.publish()
        self.mark(self.claim())
        self.call(producer.RECEIVE, dict(self.event, message_id='om_reply', event_id='om_reply',
                  reply_v2={'parent_message_id': 'om_original', 'text': '其他 + 按已审方案实现'}))
        msg = self.request(producer.CLAIM)[1]['message']['payload']
        self.assertEqual(msg['action'], {'action': 'clarify', 'text': '其他 + 按已审方案实现'})

    def test_choice_edits_use_only_the_winning_channel_and_original_button_position(self):
        for source, name in (('desktop', '桌面'), ('feishu', '飞书')):
            for position, purpose, label in ((1, 'plan_choice', '先做晨报'), (2, 'implement_choice', '先做晚刊')):
                kind = f'choose_{source}_{position}'
                with self.subTest(kind=kind):
                    self.card = envelope(dict(self.grant, wait_ref=kind), purpose, '方案', '先做哪一个？', [
                        button('先做晨报', 'choose', option_id='z'), button('先做晚刊', 'choose', option_id='a')])
                    self.publish()
                    message = 'om_' + kind
                    self.mark(self.claim(), message)
                    self.close(kind, 'private-result')
                    self.close(f'choose_{source}_{3 - position}', 'private-result', 409)
                    edit = self.claim()
                    self.assertEqual(edit['update_message_id'], message)
                    elements = edit['card']['body']['elements']
                    self.assertEqual(len(elements), 1)
                    self.assertEqual(elements[0]['text']['tag'], 'plain_text')
                    self.assertEqual(elements[0]['text']['content'].splitlines()[0], f'{name}已选择「{label}」')
                    self.assertNotIn('private-result', json.dumps(edit))
                    self.mark(edit, message)
                    self.assertEqual(self.close(kind, 'private-result')['state'], 'sent')
                    self.assertIsNone(self.claim()['card'])

    def test_choice_edits_reject_untrusted_values_and_non_choice_cards(self):
        self.publish()
        self.mark(self.claim())
        saved = self.ledger()
        for kind in ('choose_desktop_0', 'choose_feishu_3', 'choose_feishu_01', 'choose_chat_1', '任意文字'):
            self.close(kind, expected=400)
        self.close('choose_feishu_1', label='任意文字', expected=400)
        self.close('choose_desktop_2', wait_ref='other', expected=409)
        self.assertEqual(self.ledger(), saved)
        self.card = envelope(self.grant, 'release', '放行', '请确认', [button('放行', 'release', plan_hash='p')])
        self.close('choose_feishu_1', expected=400)
        self.publish()
        self.mark(self.claim(), 'om_release')
        self.close('choose_desktop_1', expected=400)
        self.assertIsNone(self.claim()['card'])

    def test_early_choice_suppresses_only_the_matching_original(self):
        self.close('choose_desktop_2', expected=400, grant_ref='other')
        self.assertEqual(self.close('choose_desktop_2')['state'], 'closed')
        self.assertEqual(self.publish()['state'], 'closed')
        self.assertIsNone(self.claim()['card'])

    def test_early_and_unsent_closures_never_enter_send_queue(self):
        self.assertEqual(self.close()['state'], 'closed')
        self.assertEqual(self.publish()['state'], 'closed')
        self.close('other', expected=409)
        self.assertIsNone(self.claim()['card'])
        self.card = envelope(dict(self.grant, grant_ref='new'), 'release', '放行', '请确认',
                             [button('放行', 'release', plan_hash='reviewed')])
        self.publish()
        self.assertEqual(self.close('revoked')['state'], 'closed')
        self.assertIsNone(self.claim()['card'])
        self.assertIsNone(self.call(OUT + 'claim', {'producer_id': 'producer-a'})['card'])

    def test_close_while_sending_recovers_expired_lease_only_with_original_receipt(self):
        self.publish()
        row = self.claim()
        self.assertEqual(self.close()['state'], 'leased')
        self.now += 61
        self.assertIsNone(self.claim()['card'])
        self.assertEqual(self.close()['state'], 'send_outcome_unknown')
        self.mark(dict(row, lease_id='different'), expected=409)
        self.mark(row)
        edit = self.claim()
        self.assertEqual(edit['update_message_id'], 'om_original')
        self.assertNotIn('button', json.dumps(edit))
        self.assertNotIn('result1', json.dumps(edit))
        self.assertIn('无法核实选项和处理端', edit['card']['body']['elements'][0]['text']['content'])
        self.mark(edit, 'om_wrong', 409)
        self.mark(edit)
        self.assertEqual(self.close()['state'], 'sent')
        self.assertIsNone(self.claim()['card'])

    def test_integration_edits_in_order_across_a_lost_receipt(self):
        self.card = envelope(self.grant, 'integration', '推送', '确认目标',
                             [button('授权', 'integrate', offer_id='offer')], offer_id='offer')
        self.publish()
        self.mark(self.claim())
        self.close('integrated', 'a' * 40, 409)
        self.close('integrate')
        self.close('integrated', 'a' * 40)
        first = self.claim()
        self.assertIsNone(self.claim()['card'])
        self.now += 181
        retry = self.claim()
        self.assertEqual(first['id'], retry['id'])
        self.mark(first, expected=409)
        self.mark(retry)
        second = self.claim()
        self.assertEqual(second['update_message_id'], first['update_message_id'])
        self.assertIn('a' * 40, json.dumps(second))
        self.mark(second)
        self.close('integrated', 'b' * 40, 409)
        self.assertIsNone(self.claim()['card'])

    def test_strict_card_fields_and_window_proof_remain_separate(self):
        self.publish(dict(self.card, grant_ref='foreign'), 400)
        self.publish(dict(self.card, secrets='untrusted'), 400)
        self.publish(envelope(self.grant, 'clarify', '不允许', '问题', [button('通过', 'record')]), 400)
        time = datetime.fromtimestamp(self.now + 120, timezone.utc).isoformat()
        def window(challenge):
            params = {'challenge_id': challenge, 'nonce': 'transport-opaque'}
            return envelope(self.grant, 'window-check', '身份', '短码',
                            [button('确认', 'feishu_window_check', **params)], expires_at=time, **params)
        self.card = window('first')
        self.publish()
        row = self.claim()
        self.assertNotIn('transport-opaque', json.dumps(row))
        self.mark(row)
        click = dict(self.event, decision_v2=row['card']['body']['elements'][1]['value'])
        self.call(producer.RECEIVE, click)
        payload = self.request(producer.CLAIM)[1]['message']['payload']
        self.assertEqual(payload['kind'], 'feishu_window_check')
        self.assertEqual(payload['action'], {'action': 'feishu_window_check', 'nonce': 'transport-opaque',
                                              'challenge_id': 'first'})
        self.assertNotEqual(window('second')['card_ref'], self.card['card_ref'])
        self.now += 121
        self.call(producer.RECEIVE, dict(click, event_id='expired'), 409)
        self.publish(window('second'), 409)

    def test_route_change_rejects_a_stale_receipt_and_disables_sync(self):
        self.publish()
        row = self.claim()
        self.hub.automation_producers = AutomationProducers([dict(self.config, project_id='project-b')])
        self.mark(row, expected=409)
        self.assertEqual(self.close()['reason'], 'route_changed')
        self.publish(expected=409)
        self.now += 65
        self.assertIsNone(self.claim()['card'])
        self.hub.automation_producers = AutomationProducers([self.config])
        self.assertIsNone(self.claim()['card'])
        self.mark(row, expected=409)

    def test_old_edit_and_exhausted_retries_stop_without_a_new_message(self):
        self.publish()
        self.mark(self.claim())
        self.close()
        for _ in range(5):
            self.assertEqual(self.claim()['update_message_id'], 'om_original')
            self.now += 181
        self.assertIsNone(self.claim()['card'])
        self.assertEqual(self.close()['reason'], 'send_attempts_exhausted')
        self.now += 15 * 86400
        self.assertEqual(self.close()['reason'], 'edit_expired')
        self.assertIsNone(self.claim()['card'])


class DecisionRouteSnapshot(TestCase):
    setUp = connector.ConnectorTests.setUp

    def test_route_refresh_replacement_and_expiration(self):
        self.connector._authorize()
        self.connector.confirm()
        route = dict(producer_id='p', channel_account_id='a', app_id='app', chat_id='chat',
                     project_id='project', device_id='device-1', generation=1)
        self.peer.config['automation_identity_contexts'] = [route]
        self.assertIsNone(self.connector.decision_snapshot())
        self.connector.connect(8766, 12345)
        snapshots = self.connector.refresh_decision_context()
        self.assertEqual(snapshots['routes'], [dict(route, route_ref=digest(route))])
        snapshots['routes'][0]['app_id'] = 'changed'
        with patch.object(self.store, 'read', side_effect=AssertionError('unexpected IO')), \
                patch.object(self.peer, 'request', side_effect=AssertionError('network')):
            self.assertEqual(self.connector.decision_snapshot()['routes'][0]['app_id'], 'app')
        route['chat_id'] = 'updated'
        self.assertNotEqual(self.connector.refresh_decision_context()['routes'][0]['route_ref'],
                            snapshots['routes'][0]['route_ref'])
        self.peer.config_error = connector.ConnectorError('offline')
        self.assertIsNone(self.connector.refresh_decision_context())
        self.assertIsNone(self.connector.decision_snapshot())
        self.peer.config_error = None
        self.assertIsNotNone(self.connector.refresh_decision_context())
        self.peer.config['automation_identity_contexts'] = [dict(route, generation=2)]
        self.assertEqual(self.connector.connect(8766, 12345)['state'], 'online')
        self.assertEqual(self.connector.decision_snapshot()['routes'], [])
        self.connector._on_revoked = lambda: None
        self.connector.revoke()
        self.assertIsNone(self.connector.decision_snapshot())
