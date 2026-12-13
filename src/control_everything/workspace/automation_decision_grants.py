"""Immutable question identities and transactional authority for workflow decisions."""
from datetime import datetime
from secrets import token_hex

from control_everything.input_validation import ProfileError
from control_everything.workspace.automation_planning import _valid_decision
from control_everything.workspace.native_progress import digest, fail, packed, row_view, task_access

ROUTE = ('producer_id', 'channel_account_id', 'app_id', 'chat_id', 'project_id', 'device_id', 'generation')
ACTIONS = {'plan_choice': ('choose', 'other'), 'implement_choice': ('choose', 'other'),
           'release': ('release',), 'clarify': ('clarify',), 'integration': ('integrate',),
           'acceptance': ('record', 'changes_requested', 'rejected', 'integrate')}


def forbidden():
    raise ProfileError('decision_forbidden', status=403)


def card_ref(grant, purpose, extra=None):
    return digest([grant['route_ref'], grant['wait_ref'], grant['grant_ref'], purpose]
                  + ([extra] if extra else []))


def _designation(db, task_id):
    row = db.execute('SELECT * FROM automation_task_acceptors WHERE task_id=?', (task_id,)).fetchone()
    return dict(row) if row else None


def _route(db, flow, designated, binding_id=None):
    rows = db.execute('''SELECT b.id,b.confirmed_at,h.hub_origin,h.device_id,h.generation,h.producer_id,
        h.account_id AS channel_account_id,h.app_id,h.chat_id,h.project_id
        FROM automation_identity_bindings b JOIN automation_identity_candidates c ON c.id=b.candidate_id
        JOIN automation_identity_challenges h ON h.id=b.challenge_id AND c.challenge_id=h.id
        WHERE b.state='active' AND h.state='confirmed' AND c.app_id=h.app_id AND c.open_id=? AND h.app_id=?
        AND b.project_id=? AND h.project_id=b.project_id AND (? IS NULL OR b.id=?)''',
        (designated['open_id'], designated['app_id'], flow['project_id'], binding_id, binding_id)).fetchall()
    # A new binding cannot silently inherit an earlier designation.
    rows = [r for r in rows if datetime.fromisoformat(r['confirmed_at']) <= datetime.fromisoformat(designated['set_at'])]
    if len(rows) != 1:
        return {}
    row = rows[0]
    route = {key: row[key] for key in ROUTE}
    return {'binding_id': row['id'], 'route': route, 'route_ref': digest(route), 'hub_origin': row['hub_origin']}


def _local(db, flow):
    event = db.execute('SELECT source_instance,payload_json FROM automation_events WHERE id=?',
                       (flow['origin_event_id'],)).fetchone()
    if not event:
        return False
    if event['source_instance'] == 'local':
        return True
    if event['source_instance'] == 'decision-replan':
        return row_view(event)['payload']['_decision']['grant']['mode'] == 'local'
    return False


def kind_for(flow, step):
    if not step or step['status'] != 'completed':
        return None
    a = flow['attention']
    if flow['status'] == 'awaiting_acceptance' and flow['phase'] == 'acceptance' and a.get('delivery_id'):
        return 'acceptance'
    if flow['status'] != 'waiting_user' or step['kind'] not in ('plan_review', 'implement'):
        return None
    if a.get('decision'):
        decision = dict(a['decision'])
        if decision.pop('decision_id', None) == step['id'] and _valid_decision(decision):
            return 'plan_choice' if step['kind'] == 'plan_review' else 'implement_choice'
    elif step['kind'] == 'plan_review':
        if a.get('clarification_step_id') == step['id'] and a.get('questions'):
            return 'clarify'
        if a.get('release_ready') and not a.get('questions') and a.get('review_step_id') == step['id']:
            return 'release'
    return None


def make_grant(db, flow, step, *, binding_id=None, offer_id=None):
    kind = 'integration' if offer_id else kind_for(flow, step)
    if not kind:
        return None
    context, a = flow['context'], flow['attention']
    ref = dict(project_id=flow['project_id'], task_id=flow['task_id'], flow_id=flow['id'],
               flow_revision=flow['revision'], step_id=step['id'], kind=kind,
               requirement_revision=context['requirement_revision'], brief_revision=context['brief_revision'],
               delivery_id=a.get('delivery_id') if kind in ('acceptance', 'integration') else None)
    if kind == 'release':
        ref.update(plan_hash=a['plan_hash'], review_hash=a['review_hash'])
    if offer_id:
        ref.update(offer_id=offer_id)
    item = task_access(db, flow['task_id'])
    ref.update(wait_ref=digest(ref), grant_ref=token_hex(32), expected_revision=item['revision'],
               progress_revision=item['progress_revision'])
    assigned = _designation(db, flow['task_id'])
    grant = {'ref': ref, 'wait_ref': ref['wait_ref'], 'grant_ref': ref['grant_ref'],
             'mode': 'local' if not assigned and _local(db, flow) else 'named', 'assigned': assigned}
    if assigned:
        grant.update(_route(db, flow, assigned, binding_id))
        if 'route_ref' in grant:
            grant['card_ref'] = card_ref(grant, kind, offer_id)
    return grant


def close_cards(attention):
    pending = list(attention.get('_close_cards', []))
    grant = attention.get('_grant')
    if grant and grant.get('card_ref'):
        pending.append({k: grant[k] for k in ('wait_ref', 'card_ref', 'grant_ref', 'route_ref', 'hub_origin')})
    return pending


def invalidate(grant):
    for key in ('route','route_ref','hub_origin','binding_id','card_ref'):
        grant.pop(key, None)
    grant['ref']['grant_ref'] = grant['grant_ref'] = token_hex(32)


def initialize(db, flow, step, *, binding_id=None, offer_id=None):
    grant = make_grant(db, flow, step, binding_id=binding_id, offer_id=offer_id)
    if not grant:
        return
    attention = flow['attention']
    attention['_grant'] = grant
    if grant.get('card_ref'):
        attention['card_retry_at'] = 0
    else:
        attention.pop('card_retry_at', None)


def rotate(db, *, task_id=None, binding_id=None, revoked=False):
    for row in db.execute("""SELECT * FROM automation_flows WHERE json_type(attention_json,'$._grant')='object'
            AND ((? IS NOT NULL AND task_id=?) OR (? AND json_extract(attention_json,'$._grant.binding_id')=?))""",
            (task_id, task_id, revoked, binding_id)).fetchall():
        flow = row_view(row)
        a = flow['attention']
        a['_close_cards'] = close_cards(a)
        previous = a.pop('_grant')
        a.pop('_card', None)
        a.pop('card_retry_at', None)
        a.pop('_offer', None)
        if previous['ref']['kind'] != 'integration':
            step = row_view(db.execute('SELECT * FROM automation_steps WHERE flow_id=? ORDER BY ordinal DESC LIMIT 1',
                                       (flow['id'],)).fetchone())
            initialize(db, flow, step, binding_id=binding_id)
        if db.execute("""UPDATE automation_flows SET attention_json=? WHERE id=? AND revision=?
                      AND json_extract(attention_json,'$._grant.grant_ref')=?""",
                      (packed(a), flow['id'], flow['revision'], previous['grant_ref'])).rowcount != 1:
            fail('decision_changed')


def live_authority(db, grant, device):
    return authority_problem(db, grant, device) is None


def authority_problem(db, grant, device):
    """Distinguish a missing snapshot from an observed change to the frozen grant."""
    ref = grant['ref']
    assigned = _designation(db, ref['task_id'])
    if grant['mode'] == 'local':
        return None if assigned is None else 'decision_authority_changed'
    if not assigned or assigned != grant['assigned'] or not grant.get('binding_id'):
        return 'decision_authority_changed'
    route = _route(db, ref, assigned, grant['binding_id'])
    if not route or any(grant[k] != val for k, val in route.items()):
        return 'decision_authority_changed'
    if not device:
        return 'decision_authority_unavailable'
    if (device['hub_origin'] != grant['hub_origin']
            or any(device[k] != grant['route'][k] for k in ('device_id', 'generation'))
            or not any(row.get('route_ref') == grant['route_ref'] and all(row.get(k) == grant['route'][k] for k in ROUTE)
                       for row in device.get('routes', ()))):
        return 'decision_authority_changed'


def verify_grant(db, ref, principal, device):
    row = db.execute('SELECT * FROM automation_flows WHERE task_id=? AND id=?',
                     (ref['task_id'], ref['flow_id'])).fetchone()
    if not row:
        fail('decision_changed')
    flow = row_view(row)
    grant = flow['attention'].get('_grant')
    if not grant or packed(grant['ref']) != packed(ref) or flow['revision'] != ref['flow_revision']:
        fail('decision_changed')
    if not live_authority(db, grant, device) or not principal(grant, device):
        forbidden()
    return grant


def latest_wait(db, task_id):
    row = db.execute("""SELECT * FROM automation_flows WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1""",
                     (task_id,)).fetchone()
    if not row:
        return None
    flow = row_view(row)
    if '_grant' not in flow['attention']:
        return None
    return flow


def require_current(db, ref, principal, device):
    from control_everything.workspace.automation_flow import AutomationQueue
    grant = verify_grant(db, ref, principal, device)
    flow = latest_wait(db, ref['task_id'])
    if not flow or flow['id'] != ref['flow_id']:
        fail('decision_changed')
    item = task_access(db, ref['task_id'], writable=True)
    step = AutomationQueue._view(db, flow['id'])['step']
    kind = ref['kind']
    if (item['project_id'] != ref['project_id'] or item['revision'] != ref['expected_revision']
            or item['progress_revision'] != ref['progress_revision'] or not step or step['id'] != ref['step_id']
            or (kind != 'integration' and kind_for(flow, step) != kind)
            or (kind == 'integration' and flow['status'] != 'completed')
            or (ref['delivery_id'] and item['current_delivery_id'] != ref['delivery_id'])
            or db.execute("SELECT 1 FROM automation_events WHERE task_id=? AND flow_id IS NULL AND consumed_at IS NULL",
                          (item['id'],)).fetchone() or AutomationQueue._flow_input_problem(db, flow)):
        fail('decision_changed')
    return grant, flow, step
