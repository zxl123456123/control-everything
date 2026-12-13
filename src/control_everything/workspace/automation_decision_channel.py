"""Translate authenticated workflow messages. Hub receipts never confer business authority."""
import json
import logging
import time

from control_everything.input_validation import ProfileError
from control_everything.workspace import automation_decision_grants as grants
from control_everything.workspace.automation_decisions import (presentation, public_offer, receipts,
                                                            submit_decision, validate_command)
from control_everything.workspace.automation_flow import AutomationQueue
from control_everything.workspace.automation_delivery_reviews import prepare_acceptance_offer
from control_everything.workspace.native_progress import digest, packed, row_view


def button(label, action, **params):
    return {'tag':'button', 'type':'primary', 'text':{'tag':'plain_text', 'content':label},
            'value':dict(action=action, **params)}


def envelope(grant, purpose, title, text, buttons, **extra):
    key = grants.card_ref(grant, purpose, extra.get('challenge_id') or extra.get('offer_id'))
    return {'purpose': purpose, 'route_ref': grant['route_ref'], 'wait_ref':grant['wait_ref'],
            'grant_ref':grant['grant_ref'], 'card_ref':key, **extra,
            'card':{'schema':'2.0', 'config':{'update_multi':True},
                    'header':{'title':{'tag':'plain_text', 'content':title}},
                    'body':{'elements':[{'tag':'div', 'text':{'tag':'plain_text', 'content':text}}, *buttons]}}}


def workflow_card(flow, offer=None, version=None):
    grant = flow['attention']['_grant']
    ref = grant['ref']
    purpose = ref['kind']
    text, options = presentation(flow)
    extra = {}
    if options:
        buttons = [button(o['label'], 'choose', option_id=o['id']) for o in options]
        text += '\n' + '\n'.join(o['label'] + ' · ' + o['impact'] for o in options)
        text += '\n其他想法请回复原卡「其他 + 新要求」。'
    elif purpose == 'release' and not flow['attention'].get('reviewed_summary'):
        buttons = []
    elif purpose == 'release':
        buttons = [button('按已审方案实现', 'release', plan_hash=ref['plan_hash'])]
        text += '\n已审方案 ' + ref['plan_hash'][:12]
    elif purpose == 'clarify':
        buttons = []
        text += '\n请回复原卡补充说明，答复后将重新规划。'
    else:
        buttons = [button('只通过验收', 'record'), button('要求修改', 'changes_requested'),
                   button('拒绝', 'rejected')] if purpose == 'acceptance' else []
        text = '第 ' + str(version) + ' 版 · ' + text
        if offer:
            target = public_offer(offer, version)
            if 'offer_id' in target:
                text += '\n授权后，复测通过将推送到 ' + target['repository'] + ' · develop'
                buttons.append(button('授权复测后推送' if not buttons else '通过并授权复测后推送',
                                      'integrate', offer_id=target['offer_id']))
                if purpose == 'integration':
                    extra['offer_id'] = target['offer_id']
    return envelope(grant, purpose, '事项 ' + flow['task_id'][:8], text, buttons, **extra)


class ChannelPrincipal:
    channel = 'feishu'
    can_identify = False

    def __init__(self, bridge, payload, device):
        self.bridge, self.payload = bridge, payload
        self.original = device

    def device(self):
        return self.bridge.snapshot()

    def refresh(self):
        self.bridge.refresh()

    def __call__(self, grant, device):
        p = self.payload
        return (grant['mode'] == 'named' and device == self.original and grant.get('assigned')
                and grant['assigned']['open_id'] == p.get('actor_open_id')
                and all(p.get(k) == grant[k] for k in ('wait_ref', 'grant_ref', 'route_ref'))
                and all(p.get(k) == grant['route'][k] for k in grants.ROUTE)
                and (p['kind'] == 'feishu_window_check' or (
                    grant['card_ref'] == p.get('card_ref') and grant['ref']['kind'] == p.get('purpose'))))


class DecisionBridge:
    def __init__(self, service, worker, *, snapshot=lambda: None, refresh=lambda: None,
                 publish=None, window_check=None):
        self.service, self.worker = service, worker
        self.snapshot, self.refresh, self.send = snapshot, refresh, publish
        self.window_check = window_check
        self._closed = set()
        self._retry = {}
        self.sync_failures = set()
        self._initialized = False
        self._routes = None

    def _check_routes(self, device):
        # Remember an observed route loss, even if the same account later reconnects.
        routes = (device['hub_origin'], frozenset(row['route_ref'] for row in device['routes']))
        if routes == self._routes:
            return
        with self.service.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            for row in db.execute("""SELECT id, attention_json FROM automation_flows
                    WHERE json_type(attention_json,'$._grant.route_ref')='text'""").fetchall():
                attention = json.loads(row['attention_json'])
                grant = attention['_grant']
                if grant['hub_origin'] == routes[0] and grant['route_ref'] in routes[1]:
                    continue
                attention['_close_cards'] = grants.close_cards(attention)
                attention.pop('card_retry_at', None)
                attention['_card'] = {'state':'unavailable','reason':'route_changed'}
                if grant['ref']['kind'] == 'integration':
                    attention.pop('_grant')
                    attention.pop('_offer', None)
                else:
                    grants.invalidate(grant)
                db.execute('UPDATE automation_flows SET attention_json=? WHERE id=? AND attention_json=?',
                           (packed(attention), row['id'], row['attention_json']))
        self._routes = routes

    def recover(self):
        with self.service.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            rows = db.execute("""SELECT * FROM automation_flows
                WHERE status IN ('waiting_user','awaiting_acceptance')
                AND json_type(attention_json,'$._grant') IS NULL""").fetchall()
            for row in rows:
                flow = row_view(row)
                view = AutomationQueue._view(db, flow['id'])
                if AutomationQueue._flow_input_problem(db, flow):
                    continue
                grants.initialize(db, flow, view['step'])
                if '_grant' in flow['attention']:
                    db.execute('UPDATE automation_flows SET attention_json=? WHERE id=?',
                               (packed(flow['attention']), flow['id']))
        self._initialized = True

    def drain(self, consumer):
        if not self._initialized:
            self.recover()
        device = self.snapshot()
        if device:
            self._check_routes(device)
        self.worker.drain_commands()
        if not device or not self.send:
            return
        with self.service.store.connection() as db:
            rows = db.execute("""SELECT i.event_id,i.payload_json,i.ack_credential_revision
                FROM automation_remote_inbox i WHERE i.hub_origin=? AND i.device_id=? AND i.generation=?
                AND i.ack_state IN ('pending','acknowledged') AND json_valid(i.payload_json)
                AND json_extract(i.payload_json,'$.kind') IN ('feishu_decision','feishu_window_check')
                ORDER BY received_at,message_id""", (device['hub_origin'],device['device_id'],device['generation'])).fetchall()
        for row in rows:
            p = json.loads(row['payload_json'])
            if (type(p.get('action')) is not dict or not p.get('origin_message_id')
                    or p.get('event_id') != row['event_id'] or not p.get('actor_open_id')
                    or row['ack_credential_revision'] != device['credential_revision']):
                continue
            if 'reply_id' in p and (p['reply_id'] != p['event_id'] or p.get('parent_message_id') != p['origin_message_id']):
                continue
            principal = ChannelPrincipal(self, p, device)
            try:
                if p['kind'] == 'feishu_window_check':
                    if self.window_check:
                        self.window_check(principal)
                    continue
                self._apply(consumer, principal)
            except ProfileError as error:
                if str(error) == 'automation_owner_lost':
                    raise
        self._sync(device)

    def _apply(self, consumer, principal):
        p = principal.payload
        with self.service.store.connection() as db:
            row = db.execute("""SELECT attention_json FROM automation_flows
                WHERE json_extract(attention_json,'$._grant.card_ref')=?""", (p.get('card_ref'),)).fetchone()
        if not row:
            return
        ref = json.loads(row[0])['_grant']['ref']
        action = dict(p['action'])
        name = action.get('action')
        if not isinstance(name, str):
            return
        if name == 'plan_other':
            action['action'] = 'other'
        if name in ('changes_requested','rejected'):
            action['reason'] = '飞书要求修改' if name == 'changes_requested' else '飞书拒绝'
        command = dict(action, ref=ref, confirmed=True, client_token=digest([p['route_ref'], p['event_id']]))
        validate_command(ref['task_id'], command)
        principal.refresh()
        submit_decision(principal, command, service=self.service, consumer=consumer)

    def publish(self, view):
        flow = view['flow']
        grant = flow['attention']['_grant']
        if not grant.get('card_ref') or not self.send:
            return {'state':'unavailable'}
        purpose = grant['ref']['kind']
        registered = flow['attention'].get('_card', {}).get('state') in ('pending', 'leased')
        offer = flow['attention'].get('_offer')
        if purpose == 'acceptance' and not registered:
            offer = prepare_acceptance_offer(self.service, flow)
        device = self.refresh()
        if not device:
            return None
        with self.service.store.connection() as db:
            current = AutomationQueue._view(db, flow['id'])['flow']
            if current['attention'].get('_grant') != grant or not grants.live_authority(db, grant, device):
                return {'state':'unavailable', 'reason':'decision_authority_changed'}
            if not registered:
                version = db.execute("SELECT COUNT(*) FROM task_deliveries WHERE task_id=? AND source='automation_verify'",
                                     (flow['task_id'],)).fetchone()[0]
        if registered:
            return self.send({'decision_status': {k: grant[k] for k in ('card_ref','wait_ref','grant_ref','route_ref')}})
        result = self.send(workflow_card(flow, offer, version))
        if result and purpose == 'acceptance':
            result = dict(result, offered=bool(offer))
        return result

    def _sync(self, device):
        with self.service.store.connection() as db:
            rows = db.execute("""SELECT task_id,id,status,phase,json_extract(attention_json,'$._close_cards') closing
              FROM automation_flows WHERE json_type(attention_json,'$._close_cards')='array'
              OR EXISTS (SELECT 1 FROM automation_steps s WHERE s.flow_id=automation_flows.id
                  AND json_type(s.request_json,'$._decision.grant.card_ref')='text')
              OR EXISTS (SELECT 1 FROM automation_events e WHERE e.id=automation_flows.origin_event_id
                  AND json_type(e.payload_json,'$._decision.grant.card_ref')='text')
              OR EXISTS (SELECT 1 FROM task_reviews r WHERE r.task_id=automation_flows.task_id
                  AND json_type(r.evidence_json,'$._decision.grant.card_ref')='text')""").fetchall()
            pending = [(entry,'revoked',entry['wait_ref']) for r in rows for entry in json.loads(r['closing'] or '[]')]
            for task_id in {r['task_id'] for r in rows}:
                for receipt in receipts(db, task_id):
                    pending.extend((entry,'revoked',entry['wait_ref']) for entry in receipt.get('close_cards', []))
                    g = receipt['grant']
                    if g.get('card_ref'):
                        if receipt['action'] == 'integrate' and receipt.get('card_offer') is False:
                            pending.append((g, 'revoked', receipt['result_ref']))
                            continue
                        action = receipt['action']
                        if (action == 'choose' and receipt.get('choice_position') in (1, 2)
                                and receipt['channel'] in ('desktop', 'feishu')):
                            action = f"choose_{receipt['channel']}_{receipt['choice_position']}"
                        pending.append((g, action, receipt['result_ref']))
                        if receipt['action'] == 'integrate':
                            step = db.execute("""SELECT json_extract(s.result_json,'$.remote_sha') FROM automation_steps s
                                JOIN automation_flows f ON f.id=s.flow_id WHERE f.status='completed'
                                AND s.flow_id=? AND s.kind='integrate' AND s.status='completed'
                                AND json_extract(s.request_json,'$.integration_target.review_id')=?""",
                                (g['ref']['flow_id'], receipt['result_ref'])).fetchone()
                            if step:
                                pending.append((g, 'integrated', step[0]))
        for grant, action, result in pending:
            key = (grant['card_ref'], action)
            if (key in self._closed or self._retry.get(key, 0) > time.monotonic()
                    or grant['hub_origin'] != device['hub_origin']
                    or not any(r['route_ref'] == grant['route_ref'] for r in device['routes'])):
                continue
            self._retry[key] = time.monotonic() + 30
            try:
                update = {k: grant[k] for k in ('card_ref','wait_ref','grant_ref')}
                result = self.send({'decision_update': dict(update, result_kind=action, result_ref=result)})
                if result and result.get('state') in ('sent','closed','send_outcome_unknown','unavailable'):
                    self._closed.add(key)
                    if result['state'] in ('send_outcome_unknown','unavailable'):
                        self.sync_failures.add(grant['card_ref'])
            except Exception as error:
                logging.getLogger(__name__).warning('Decision card sync delayed: %s', type(error).__name__)
