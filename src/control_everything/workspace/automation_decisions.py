"""One local decision transaction per authenticated workflow wait."""
import json
import ntpath
from uuid import uuid4

from control_everything.input_validation import ProfileError
from control_everything.workspace import automation_delivery_reviews as reviews, dispatch, task_messages
from control_everything.workspace.automation_decision_grants import (
    ACTIONS, forbidden, latest_wait, live_authority, require_current)
from control_everything.workspace.automation_flow import AutomationQueue, SCOPE_FIELDS
from control_everything.workspace.automation_integration_targets import is_github_https_remote
from control_everything.workspace.automation_planning import PLAN_RELEASE, read_plan
from control_everything.workspace.native_progress import body_fields, digest, fail, packed, row_view, task_access, touch
from control_everything.workspace.store import now_utc


LABELS = {'choose': '已选择方案', 'other': '已提交新要求，重新规划', 'clarify': '已补充说明',
          'release': '已确认按此版实施', 'record': '已通过验收，未授权推送',
          'changes_requested': '已要求修改', 'rejected': '本版未通过',
          'integrate': '已授权复测通过后推送到 develop'}
FIELDS = {'choose': ('option_id',), 'other': ('text',), 'clarify': ('text',), 'release': ('plan_hash',),
          'record': (), 'changes_requested': ('reason',), 'rejected': ('reason',), 'integrate': ('offer_id',)}


def validate_command(task_id, body, *, status=False):
    required = ('ref', 'client_token')
    if not status:
        action = body.get('action') if isinstance(body, dict) else None
        if type(action) is not str or action not in FIELDS or body.get('confirmed') is not True:
            raise ProfileError('invalid_decision')
        required += ('confirmed', 'action') + FIELDS[action]
    body_fields(body, required)
    ref = body['ref']
    if (not isinstance(ref, dict) or ref.get('task_id') != task_id or
            any(type(ref.get(k)) is not str or not ref[k] for k in ('flow_id', 'grant_ref', 'wait_ref'))):
        raise ProfileError('invalid_decision')
    if not status:
        for key in FIELDS[action]:
            task_messages._text(body[key], key, {'reason': 10000, 'text': 2000}.get(key, 256), required=True)


def receipts(db, task_id):
    for row in db.execute("""SELECT json_extract(s.request_json,'$._decision') AS receipt, s.created_at stamp
           FROM automation_steps s JOIN automation_flows f ON s.flow_id=f.id
           WHERE f.task_id=? AND json_type(s.request_json,'$._decision')='object'
           UNION ALL SELECT json_extract(payload_json,'$._decision'), received_at FROM automation_events
           WHERE task_id=? AND json_type(payload_json,'$._decision')='object'
           UNION ALL SELECT json_extract(evidence_json,'$._decision'),created_at FROM task_reviews
           WHERE task_id=? AND delivery_id IS NOT NULL AND json_type(evidence_json,'$._decision')='object'
           ORDER BY stamp DESC""", (task_id, task_id, task_id)):
        yield json.loads(row['receipt'])


def result_text(record, label=None):
    source = {'desktop': '桌面', 'feishu': '飞书'}.get(record['channel'], '')
    if record['action'] == 'choose':
        if isinstance(label, str) and 0 < len(label) <= 60:
            return f'{source}已选择「{label}」'
        return LABELS['choose'] + '，历史记录无法核实具体选项。'
    return source + LABELS[record['action']]


def visible_result(db, record):
    # Only the direct successor owns the frozen option. Never infer it from the latest question.
    label = None
    if record['action'] == 'choose':
        ref = record['grant']['ref']
        row = db.execute("""SELECT json_extract(request_json,'$.plan_choice.label')
            FROM automation_steps WHERE id=? AND flow_id=?
              AND json_extract(request_json,'$.plan_choice.decision_id')=?
              AND json_extract(request_json,'$._decision.grant.grant_ref')=?""",
            (record['result_ref'], ref['flow_id'], ref['step_id'], ref['grant_ref'])).fetchone()
        label = row[0] if row else None
    return result_text(record, label)


def presentation(flow, summary=None):
    a = flow['attention']
    kind = a['_grant']['ref']['kind']
    if kind in ('plan_choice', 'implement_choice'):
        return a['decision']['question'], a['decision']['options']
    if kind == 'clarify':
        return '\n'.join(a['questions']), []
    if kind == 'release':
        content = a.get('reviewed_summary') or summary
        if not content:
            return '本版没有经审查可分享的摘要，请在桌面工作台打开原事项，核对方案后确认。', []
        return content + '\n确认按本版开始实施？', []
    return '请核对本版交付的实测结果。', []


def _display_result(db, record, principal):
    text = visible_result(db, record)
    if principal.sync_failed(record['grant'].get('card_ref')):
        text += '。原卡未能同步，请在工作台 → 原事项 → 流程记录核对。'
    return text


def current_decision(db, task_id, principal, *, original=None):
    task_access(db, task_id)
    result = {'ref': None, 'kind': 'none', 'question': '', 'options': [], 'actions': [], 'reason': None,
              'latest_result': None}
    device = principal.device()
    flow = latest_wait(db, task_id)
    if original is not None and (not flow or flow['attention']['_grant']['ref'] != original):
        # The window may still be polling a question already answered from Feishu.
        prior = next((r for r in receipts(db, task_id) if r['grant']['ref'] == original), None)
        if not prior or not live_authority(db, prior['grant'], device) or not principal(prior['grant'], device):
            forbidden()
        result['prior_ref'] = {k: original[k] for k in ('task_id', 'wait_ref', 'grant_ref')}
        result['latest_result'] = _display_result(db, prior, principal)
        return result
    last = next(receipts(db, task_id), None)
    if last:
        result['latest_result'] = LABELS[last['action']]
    if last and live_authority(db, last['grant'], device) and principal(last['grant'], device):
        result['latest_result'] = _display_result(db, last, principal)
    if not flow:
        return result
    grant = flow['attention']['_grant']
    ref = grant['ref']
    kind = ref['kind']
    card = flow['attention'].get('_card', {})
    if card.get('state') in ('unavailable', 'send_outcome_unknown'):
        detail = {'send_attempts_exhausted': '发送次数已用尽', 'send_outcome_unknown': '发送结果未能确认',
                  'card_not_found': '未找到登记记录', 'route_changed': '发送通道已变更',
                  'decision_authority_changed': '原授权已变更'}.get(card.get('reason') or card['state'], '暂不可核实')
        result['reason'] = f'飞书原卡{detail}，请在工作台 → 原事项 → 流程记录核对。'
    if kind == 'integration':
        result['reason'] = result['reason'] or '已通过验收，后续推送请由指定人在飞书单独确认。'
        return result
    result.update(ref=ref, kind=kind)
    if not live_authority(db, grant, device):
        if original is not None:
            forbidden()
        result['reason'] = result['reason'] or '等待核对指定人或设备连接。'
        return result
    if not principal(grant, device):
        if original is not None:
            forbidden()
        result['reason'] = result['reason'] or '等待指定人确认。'
        if principal.can_identify:
            result['actions'] = ['identify']
        return result
    try:
        require_current(db, ref, principal, device)
    except ProfileError:
        result['reason'] = '事项或执行条件已变化，请核对最新进展。'
        return result
    summary = None
    if kind == 'release':
        plan = row_view(AutomationQueue._step(db, flow['attention']['plan_step_id']))
        summary = read_plan(plan)['plan']
    question, options = presentation(flow, summary)
    result.update(question=question, options=options, actions=list(ACTIONS[kind]))
    return result


def public_offer(offer, version):
    if not offer:
        return {'reason': '尚无可用的推送目标。'}
    remote = offer['target']['remote_url']
    repository = (remote.removeprefix('https://github.com/') if is_github_https_remote(remote)
                  else ntpath.basename(remote.rstrip('/\\'))).removesuffix('.git')
    if not repository:
        return {'reason': '无法核对目标仓库。'}
    return {'offer_id': offer['decision_id'], 'delivery_version': version, 'repository': repository,
            'branch': 'develop', 'expected_base': offer['target']['expected_base'], 'effect': 'push_after_retest'}


def preflight(service, principal, ref):
    with service.store.connection() as db:
        db.execute('BEGIN')
        _, flow, _ = require_current(db, ref, principal, principal.device())
        if ref['kind'] != 'acceptance':
            fail('delivery_changed')
        version = db.execute("SELECT COUNT(*) FROM task_deliveries WHERE task_id=? AND source='automation_verify'",
                             (flow['task_id'],)).fetchone()[0]
    offer = reviews.prepare_acceptance_offer(service, flow)
    principal.refresh()
    with service.store.connection() as db:
        db.execute('BEGIN')
        require_current(db, ref, principal, principal.device())
    return public_offer(offer, version)


class Decision:
    """The caller's authority is re-read in the same transaction that consumes the question."""
    def __init__(self, principal, command):
        self.principal, self.body = principal, command
        self.ref, self.action = command['ref'], command.get('action')
        self.task_id = self.ref['task_id']
        self.request = digest([principal.channel, command['client_token']])
        self.hash = digest(command)

    def lookup(self, db, *, status=False):
        task_access(db, self.task_id)
        for record in receipts(db, self.task_id):
            same = record['request'] == self.request
            if not same and record['grant']['wait_ref'] != self.ref['wait_ref']:
                continue
            grant = record['grant']
            device = self.principal.device()
            if (grant['grant_ref'] != self.ref['grant_ref'] or not live_authority(db, grant, device)
                    or not self.principal(grant, device)):
                forbidden()
            if packed(grant['ref']) != packed(self.ref) or same and not status and record['hash'] != self.hash:
                fail('decision_conflict')
            return dict(ref=self.ref, disposition='replayed' if same else 'handled', result_ref=record['result_ref'],
                        latest_result=visible_result(db, record))
        if status:
            require_current(db, self.ref, self.principal, self.principal.device())
        return None

    def check(self, db):
        grant, flow, step = require_current(db, self.ref, self.principal, self.principal.device())
        if self.action not in ACTIONS[self.ref['kind']]:
            fail('decision_changed')
        if self.action == 'choose' and not any(
                row['id'] == self.body['option_id'] for row in flow['attention']['decision']['options']):
            fail('decision_changed')
        if self.action == 'release':
            if self.body['plan_hash'] != self.ref['plan_hash']:
                fail('decision_changed')
            if self.principal.channel == 'feishu' and not flow['attention'].get('reviewed_summary'):
                forbidden()
        if self.ref['kind'] == 'integration' and (self.principal.channel != 'feishu'
                or self.body.get('offer_id') != self.ref['offer_id']):
            forbidden()
        return grant, flow, step

    def receipt(self, db, result_ref):
        grant, flow, _ = self.check(db)
        record = {'grant': grant, 'action': self.action, 'request': self.request, 'hash': self.hash,
                  'channel': self.principal.channel, 'result_ref': result_ref,
                  'close_cards': flow['attention'].get('_close_cards', []),
                  'card_offer': flow['attention'].get('_card', {}).get('offered')}
        label = None
        if self.action == 'choose':
            choices = flow['attention']['decision']['options']
            position, label = next((index, option['label']) for index, option in enumerate(choices, 1)
                                   if option['id'] == self.body['option_id'])
            record['choice_position'] = position
        self.result = dict(ref=self.ref, disposition='applied', result_ref=result_ref,
                           latest_result=result_text(record, label))
        return record


def resolve_scope(consumer, flow, step):
    original = {k: step['request']['params'][k] for k in SCOPE_FIELDS}
    try:
        current = consumer.adapter.prepare_scope(flow['context']['input']['directory']['path'], original['worktreeId'])
    except Exception as exc:
        raise ProfileError('scope_unavailable', status=409) from exc
    facts = step['result'].get('facts') or {}
    if (current != original or not step.get('binding') or facts.get('binding') != step['binding']
            or any(step['binding'].get(k) != original[k] for k in ('worktreeId', 'environmentId', 'runtimeId'))):
        fail('automation_step_changed')
    return original


def submit_decision(principal, command, *, consumer=None, service=None):
    decision = Decision(principal, command)
    with service.store.connection() as db:
        db.execute('BEGIN')
        previous = decision.lookup(db)
        if previous:
            return previous
        grant, flow, step = decision.check(db)
    ref = decision.ref
    actor = (grant['assigned'] or {}).get('open_id', 'local_owner')
    if ref['kind'] in ('acceptance', 'integration'):
        mode = decision.action if decision.action in ('record', 'integrate') else None
        token = ('record-' + ref['delivery_id'] if mode == 'record' else
                 command['offer_id'] if mode == 'integrate' else decision.request)
        body = {k: ref[k] for k in ('delivery_id', 'expected_revision', 'progress_revision')}
        body.update(confirmed=True, client_token=token, reason=command.get('reason', ''),
                    verdict='approved' if mode else decision.action)
        reviews.review_delivery(service, ref['task_id'], body, reviewer=actor, approval=mode, decision=decision)
    elif consumer is None or consumer.lease is None:
        raise ProfileError('automation_consumer_unavailable', status=503)
    elif decision.action == 'other':
        scope = resolve_scope(consumer, flow, step)
        principal.refresh()
        reserve_replan(consumer.lease, principal, command, scope, consumer=consumer, decision=decision)
    elif decision.action == 'release':
        message = dict(source='human', quoted=False, actor_id=actor, text=PLAN_RELEASE,
                       decision_id=flow['attention'].get('release_decision_id'))
        consumer.release_plan(ref['flow_id'], message, decision=decision)
    else:
        choice = {k: ref[k] for k in ('task_id', 'flow_id', 'requirement_revision')}
        choice['decision_id'] = step['id']
        if decision.action == 'choose':
            if step['kind'] == 'implement':
                resolve_scope(consumer, flow, step)
            principal.refresh()
            choice['choice_id'] = command['option_id']
            consumer.select_plan_option(choice, actor, None, None, decision=decision)
        else:
            choice.update(text=command['text'], parent_message_id=ref['wait_ref'])
            consumer.clarify_plan(choice, decision.request, actor, None, None, decision=decision)
    if not hasattr(decision, 'result'):
        fail('decision_changed')
    return decision.result


def reserve_replan(lease, principal, command, scope, *, consumer, decision):
    queue = consumer.queue
    with queue.store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        queue._guard(db, lease)
        grant, flow, step = decision.check(db)
        if (flow['status'] != 'waiting_user' or step['status'] != 'completed'
                or step['kind'] not in ('plan_review', 'implement')
                or any(step['request']['params'].get(k) != scope[k] for k in SCOPE_FIELDS)):
            fail('decision_changed')
        from control_everything.workspace.automation_boundaries import automation_control_state
        if automation_control_state(db, flow['task_id'])['occupied'] or db.execute(
                """SELECT 1 FROM automation_steps s JOIN automation_flows f ON s.flow_id=f.id
                WHERE f.project_id=? AND s.writes_project=1
                AND s.status IN ('reserved','dispatching','running','unknown','cancelling')""",
                (flow['project_id'],)).fetchone():
            fail('automation_project_busy')
        task_id, stamp = flow['task_id'], now_utc()
        item = task_access(db, task_id, writable=True)
        successor, event_id, plan_id = str(uuid4()), str(uuid4()), str(uuid4())
        record = decision.receipt(db, successor)
        old = flow['context']
        prior = old['input']
        brief = prior['brief']
        text = (brief['request_text'] or item['title']) + '\n\n补充要求\n' + command['text']
        if db.execute("""UPDATE automation_flows SET status='cancelled',attention_json=?,revision=revision+1,
                     updated_at=? WHERE id=? AND status='waiting_user' AND revision=?
                     AND json_extract(attention_json,'$._grant.grant_ref')=?""",
                     (packed({'reason':'superseded_by_requirement', 'successor_id':successor,
                              'decision':flow['attention']['decision']}), stamp, flow['id'],
                      flow['revision'], grant['grant_ref'])).rowcount != 1:
            fail('decision_changed')
        dispatch.save_brief_in_connection(db, task_id, {
            **{key: brief[key] for key in ('acceptance_text', 'constraints_text', 'references', 'execution_directory_id')},
            'expected_revision': old['brief_revision'], 'request_text': text})
        touch(db, item, 'doing')
        db.execute('UPDATE task_items SET current_delivery_id=NULL WHERE id=?', (task_id,))
        brief = dispatch._brief(db, task_id)
        revision = item['revision'] + 1
        req = {'agent': prior['request']['agent'], 'worktree_id': scope['worktreeId']}
        if 'verification' in prior['request']:
            req['verification'] = prior['request']['verification']
        payload = dict(title=item['title'], brief=brief, directory=prior['directory'], request=req)
        counts = db.execute("""SELECT MAX(json_extract(request_json,'$.plan_attempt')),
            SUM(CASE WHEN kind='implement' AND json_type(request_json,'$.repair_of')='object' THEN 1 ELSE 0 END)
            FROM automation_steps WHERE flow_id=?""", (flow['id'],)).fetchone()
        used = max(old.get('plan_revisions_used', 0), counts[0] or 0)
        context = dict(input=payload, requirement_revision=revision, brief_revision=brief['revision'],
                       policy_version=old['policy_version'], requires_explicit_release=True, plan_revisions_used=used,
                       repairs_used=old.get('repairs_used', 0) + counts[1], previous_flow_id=flow['id'],
                       previous_step_id=step['id'], previous_delivery_id=item.get('current_delivery_id'))
        origin = dict(payload, _decision=record)
        db.execute("""INSERT INTO automation_events (id,source_instance,source_event_id,task_id,project_id,
                   actor_id,authorization,requirement_revision,brief_revision,request_hash,payload_json,received_at,consumed_at)
                   VALUES(?,'decision-replan',?,?,?,?,'explicit_assignment',?,?,?,?,?,?)""",
                   (event_id, grant['wait_ref'], task_id, flow['project_id'], principal.channel, revision,
                    brief['revision'], digest(origin), packed(origin), stamp, stamp))
        db.execute("""INSERT INTO automation_flows(id,task_id,project_id,origin_event_id,status,phase,
                   context_json,created_at,updated_at) VALUES(?,?,?,?,'running','plan',?,?,?)""",
                   (successor,task_id,flow['project_id'],event_id,packed(context),stamp,stamp))
        db.execute('UPDATE automation_events SET flow_id=? WHERE id=?', (successor,event_id))
        previous = list(step['request'].get('plan_choices', []))
        request = consumer.plan_request(step, context, scope, 'plan', used, previous_choices=previous)
        db.execute("""INSERT INTO automation_steps(id,flow_id,ordinal,kind,attempt,owner_generation,writes_project,
                   status,operation_id,request_json,created_at,updated_at)
                   VALUES(?,?,1,'plan',0,?,0,'reserved',?,?,?,?)""",
                   (plan_id, successor, lease.generation, f'{int(queue.clock()*1000)}-{uuid4().hex}',
                    packed({'context':context, **request}), stamp, stamp))
        queue._guard(db, lease)
