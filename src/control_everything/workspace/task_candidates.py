"""Compare two worktrees for one task and send edits to its selected provider session."""

import json
import re
import time
from uuid import UUID, uuid4

from control_everything.input_validation import ProfileError
from control_everything.workspace import dispatch, task_messages
from control_everything.workspace.native_progress import (
    body_fields, check_versions, digest, fail, packed, task_access,
)
from control_everything.workspace.task_schema import MAX_REVISION


# A claim from a previous service process may already have reached the host.
_PROCESS_ID = uuid4().hex


def _operation_id():
    return f'{int(time.time() * 1000)}-{uuid4().hex}'


def _chat_identity(row, scope):
    suffix = str(UUID(row['operation_id'].split('-')[1])).replace('-', '_')
    return {'contractVersion': 1, 'agent': row['agent'], 'sessionId': f"{row['agent']}_{suffix}",
            **{key: scope[key] for key in ('runtimeId', 'environmentId', 'repoId', 'worktreeId')}}


def _matches_chat(identity, reply):
    return (isinstance(reply, dict) and all(reply.get(key) == value for key, value in identity.items()
                                            if key != 'contractVersion')
            and type(reply.get('fence')) is int and reply['fence'] > 0)


def _slot(value):
    if value not in ('A', 'B'):
        raise ProfileError('invalid_progress_request', 'slot')
    return value


def _version(body):
    value = body['expected_version']
    if type(value) is not int or not 1 <= value <= MAX_REVISION:
        raise ProfileError('invalid_progress_request', 'expected_version')
    return value


def _context(db, task_id, *, writable=False):
    item = task_access(db, task_id, writable=writable)
    group = db.execute('SELECT * FROM task_comparisons WHERE task_id=?', (task_id,)).fetchone()
    if group is not None:
        if item['project_id'] != group['project_id']:
            fail('project_directory_mismatch')
        current = dispatch._directory(db, item['project_id'], group['directory_id'])
        if current['path'] != group['directory_path']:
            fail('project_directory_mismatch')
    return item, group


def _candidate(db, task_id, slot):
    row = db.execute('SELECT * FROM task_candidates WHERE task_id=? AND slot=?', (task_id, slot)).fetchone()
    if row is None:
        raise ProfileError('candidate_not_found', status=404)
    return dict(row)


def _intent(db, task_id, body):
    item, group = _context(db, task_id, writable=True)
    if group is not None:
        if group['client_token'] != body['client_token'] or group['request_hash'] != digest(body):
            fail('item_changed')
        return None
    check_versions(item, body)
    brief = dispatch._brief(db, task_id)
    if brief['revision'] != body['brief_revision']:
        fail('brief_changed')
    directory = dispatch._directory(db, item['project_id'], brief['execution_directory_id'])
    prompt = '\n\n'.join(part for part in (item['title'], brief['request_text'], brief['acceptance_text'],
                                           brief['constraints_text'], '\n'.join(brief['references'])) if part)
    return item['project_id'], directory, prompt


def _feedback_request(body):
    body_fields(body, ('slot', 'expected_version', 'client_token', 'text'))
    return (_slot(body['slot']), _version(body),
            task_messages._text(body['text'], 'text', 10000, required=True))


def _same_request(db, task_id, body):
    row = db.execute('SELECT request_hash,request_id,slot,state FROM task_candidate_feedback '
                     'WHERE task_id=? AND client_token=?',
                     (task_id, body['client_token'])).fetchone()
    if row and (row['slot'] != body['slot'] or row['request_hash'] != digest(body)):
        fail('item_changed')
    return row


def _selected(group, slot, version):
    if group is None or group['selected'] != slot or group['version'] != version:
        fail('item_changed')


class TaskCandidates:
    def __init__(self, store, adapter=None):
        self.store = store
        self.adapter = adapter

    def _available(self):
        return self.adapter is not None and self.adapter.available

    def create(self, task_id, body):
        body_fields(body, ('expected_revision', 'brief_revision', 'client_token', 'A', 'B'))
        for slot in ('A', 'B'):
            choice = body[slot]
            body_fields(choice, ('agent', 'direction'))
            if choice['agent'] not in ('codex', 'claude'):
                raise ProfileError('invalid_progress_request', 'agent')
            task_messages._text(choice['direction'], 'direction', 4000, required=True)
        with self.store.connection() as db:
            intent = _intent(db, task_id, body)
        if intent is None:
            return self.get(task_id)
        if not self._available():
            fail('runtime_unavailable')
        project_id, directory, prompt = intent
        base = self.adapter.candidate_base(directory['path'])
        if not isinstance(base.get('head'), str) or not re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})', base['head']):
            fail('project_directory_mismatch')
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            current = _intent(db, task_id, body)
            if current is not None:
                if current != intent:
                    fail('item_changed')
                db.execute('INSERT INTO task_comparisons(task_id,project_id,directory_id,directory_path,base_json,'
                           'prompt,client_token,request_hash) VALUES(?,?,?,?,?,?,?,?)',
                           (task_id, project_id, directory['binding_id'], directory['path'], packed(base),
                            prompt, body['client_token'], digest(body)))
                for slot in ('A', 'B'):
                    operation = _operation_id()
                    db.execute('INSERT INTO task_candidates(task_id,slot,agent,direction,operation_id,state) '
                               "VALUES(?,?,?,?,?,'pending')",
                               (task_id, slot, body[slot]['agent'], body[slot]['direction'], operation))
        return self.get(task_id)

    def start(self, task_id, slot):
        _slot(slot)
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            _, group = _context(db, task_id, writable=True)
            row = _candidate(db, task_id, slot)
            claimed = row['state'] == 'pending'
            if claimed:
                if not self._available():
                    fail('runtime_unavailable')
                db.execute("UPDATE task_candidates SET state='starting',detail=? WHERE task_id=? AND slot=?",
                           (_PROCESS_ID, task_id, slot))
        if claimed:
            self._launch(group, row)
        return self.get(task_id)

    def _launch(self, group, row):
        task_id, slot = row['task_id'], row['slot']
        base = json.loads(group['base_json'])
        operation = row['operation_id']
        state, detail, binding = 'unknown', 'launch_unconfirmed', None
        try:
            scope = self.adapter.create_candidate_tree(group['directory_path'], base, slot, operation.split('-')[1])
            if (any(scope.get(key) != base[key] for key in ('runtimeId', 'environmentId', 'repoId'))
                    or not scope.get('cwd') or not scope.get('worktreeId') or scope['worktreeId'] == base['worktreeId']):
                fail('project_directory_mismatch')
            with self.store.connection() as db:
                db.execute('BEGIN IMMEDIATE')
                _context(db, task_id, writable=True)
                for sibling in db.execute('SELECT scope_json FROM task_candidates WHERE task_id=? AND slot<>? '
                                          'AND scope_json IS NOT NULL', (task_id, slot)):
                    other = json.loads(sibling['scope_json'])
                    if other['worktreeId'] == scope['worktreeId'] or other['cwd'] == scope['cwd']:
                        fail('binding_changed')
                db.execute('UPDATE task_candidates SET scope_json=? WHERE task_id=? AND slot=?',
                           (packed(scope), task_id, slot))
            prompt = (f"{group['prompt']}\n\n方案 {slot}\n{row['direction']}\n\n"
                      "请在当前工作树实现这个方向。按项目现有方式在本机独立端口启动可操作的页面预览，"
                      "并保留服务供用户比较和继续反馈。")
            identity = _chat_identity(row, scope)
            reply = self.adapter.create_candidate({**identity, 'operationId': operation, 'prompt': prompt})
            if reply.get('refused') is True:
                state, detail = 'failed', reply.get('reason') or 'agent_unavailable'
            elif _matches_chat(identity, reply):
                state, detail, binding = 'running', '', packed(identity)
        except ProfileError:
            detail = 'binding_changed'
        except Exception:
            # The owner may have accepted a request whose reply was lost.
            detail = 'launch_unconfirmed'
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            try:
                _context(db, task_id, writable=True)
            except ProfileError:
                state, detail, binding = 'unknown', 'binding_changed', None
            db.execute('UPDATE task_candidates SET state=?,detail=?,binding_json=? WHERE task_id=? AND slot=? '
                       "AND operation_id=? AND state='starting'", (state, detail, binding, task_id, slot, operation))

    def _observe(self, task_id, row):
        # A persisted scope and deterministic session ID also permit read-only
        # recovery if the host created the chat but the create reply was lost.
        if not row['scope_json'] or not self._available():
            return 'binding_unavailable', None
        identity = _chat_identity(row, json.loads(row['scope_json']))
        try:
            facts = self.adapter.observe_candidate(identity)
        except Exception:
            return 'binding_unavailable', None
        if not _matches_chat(identity, facts):
            return 'binding_unavailable', None
        if row['state'] != 'running':
            with self.store.connection() as db:
                db.execute('BEGIN IMMEDIATE')
                _context(db, task_id, writable=True)
                db.execute("UPDATE task_candidates SET state='running',detail='',binding_json=? "
                           "WHERE task_id=? AND slot=? AND operation_id=? AND state IN ('starting','unknown')",
                           (packed(identity), task_id, row['slot'], row['operation_id']))
        activity = facts.get('activity')
        if activity == 'idle':
            return activity, facts['fence']
        return activity if activity in ('working', 'blocked', 'failed') else 'binding_unavailable', None

    def get(self, task_id):
        with self.store.connection() as db:
            _, group = _context(db, task_id)
            if group is None:
                return {'task_id': task_id, 'comparison': None}
            rows = [dict(row) for row in db.execute('SELECT * FROM task_candidates WHERE task_id=? ORDER BY slot',
                                                    (task_id,))]
            pending = [dict(row) for row in db.execute('SELECT * FROM task_candidate_feedback WHERE task_id=? '
                       "AND state IN ('unknown','sending')", (task_id,))]
            # Only the latest user input for the selected session can advance the current summary.
            latest = db.execute('SELECT * FROM task_candidate_feedback WHERE task_id=? AND slot=? '
                                'ORDER BY rowid DESC LIMIT 1', (task_id, group['selected'])).fetchone()
            if latest and latest['state'] == 'input_accepted':
                pending.append(dict(latest))
        observations = {r['slot']: self._observe(task_id, r) for r in rows
                        if r['state'] in ('running', 'unknown') or r['state'] == 'starting' and r['detail'] != _PROCESS_ID}
        if self._available():
            for message in pending:
                params = json.loads(message['params_json'])
                try:
                    receipt = self.adapter.candidate_feedback_receipt(
                        {key: value for key, value in params.items() if key not in ('text', 'fence')})
                except Exception:
                    continue
                self._receipt(params, receipt)
        with self.store.connection() as db:
            db.execute('BEGIN')
            _, group = _context(db, task_id)
            choices = []
            for row in db.execute('SELECT * FROM task_candidates WHERE task_id=? ORDER BY slot', (task_id,)):
                detail, fence = observations.get(row['slot'], (row['detail'], None))
                binding = json.loads(row['binding_json'] or '{}')
                state = row['state']
                if state == 'starting':
                    state, detail = ('starting', '') if detail == _PROCESS_ID else ('unknown', 'launch_unconfirmed')
                choices.append({'slot': row['slot'], 'agent': row['agent'], 'direction': row['direction'],
                                'state': state, 'detail': detail, 'can_send': fence is not None,
                                'session_id': binding.get('sessionId'),
                                'worktree_id': json.loads(row['scope_json'] or '{}').get('worktreeId')})
            messages = [dict(row) for row in db.execute('SELECT slot,body_text AS text,state,request_id '
                        'FROM task_candidate_feedback WHERE task_id=? ORDER BY rowid', (task_id,))]
            return {'task_id': task_id, 'comparison': {'baseline': json.loads(group['base_json'])['head'],
                    'version': group['version'], 'selected': group['selected'], 'candidates': choices, 'feedback': messages}}

    def select(self, task_id, body):
        body_fields(body, ('slot', 'expected_version'))
        slot, version = _slot(body['slot']), _version(body)
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            _, group = _context(db, task_id, writable=True)
            _candidate(db, task_id, slot)
            if group['version'] != version:
                fail('item_changed')
            if group['selected'] != slot:
                if version == MAX_REVISION:
                    fail('revision_exhausted')
                db.execute('UPDATE task_comparisons SET selected=?,version=version+1 WHERE task_id=?', (slot, task_id))
        return self.get(task_id)

    def feedback_status(self, task_id, body):
        slot, _, _ = _feedback_request(body)
        with self.store.connection() as db:
            db.execute('BEGIN')
            _context(db, task_id)
            row = _same_request(db, task_id, body)
            if row is None:
                return {'request_id': None, 'slot': slot, 'state': 'not_observed'}
            return {field: row[field] for field in ('request_id', 'slot', 'state')}

    def feedback(self, task_id, body):
        slot, version, text = _feedback_request(body)
        with self.store.connection() as db:
            _, group = _context(db, task_id, writable=True)
            replay = _same_request(db, task_id, body)
            if not replay:
                _selected(group, slot, version)
                row = _candidate(db, task_id, slot)
        if replay:
            return self.get(task_id)
        _, fence = self._observe(task_id, row)
        if fence is None:
            fail('binding_changed')
        operation = _operation_id()
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            _, group = _context(db, task_id, writable=True)
            replay = _same_request(db, task_id, body)
            if not replay:
                _selected(group, slot, version)
                row = _candidate(db, task_id, slot)
                identity = _chat_identity(row, json.loads(row['scope_json']))
                if row['state'] != 'running' or identity != json.loads(row['binding_json'] or '{}'):
                    fail('binding_changed')
                params = {**identity, 'operationId': operation, 'fence': fence, 'text': text}
                db.execute('INSERT INTO task_candidate_feedback(request_id,task_id,slot,client_token,request_hash,'
                           "body_text,params_json,state) VALUES(?,?,?,?,?,?,?,'sending')",
                           (operation, task_id, slot, body['client_token'], digest(body), text, packed(params)))
        if not replay:
            try:
                receipt = self.adapter.send_candidate_feedback(params)
            except Exception:
                receipt = {}
            self._receipt(params, receipt)
        return self.get(task_id)

    def _receipt(self, params, response):
        state = 'unknown'
        if (isinstance(response, dict) and response.get('operationId') == params['operationId']
                and response.get('sessionId') == params['sessionId']):
            state = {'pending': 'sending', 'refused': 'refused'}.get(response.get('state'), 'unknown')
            if (response.get('state') == 'accepted' and isinstance(response.get('providerItemId'), str)
                    and response['providerItemId']):
                state = 'turn_started' if response.get('turnStarted') is True else 'input_accepted'
        with self.store.connection() as db:
            db.execute("UPDATE task_candidate_feedback SET state=?,receipt_json=? WHERE request_id=? "
                       "AND (state IN ('sending','unknown') OR (state='input_accepted' AND ?='turn_started' "
                       "AND json_extract(receipt_json,'$.providerItemId')=?))",
                       (state, packed(response), params['operationId'], state,
                        response['providerItemId'] if state == 'turn_started' else None))

    def preview_target(self, task_id, slot):
        with self.store.connection() as db:
            item, group = _context(db, task_id, writable=True)
            row = _candidate(db, task_id, _slot(slot))
            if not row['scope_json'] or row['state'] != 'running':
                fail('preview_unavailable')
            return item['title'], group['directory_path'], json.loads(row['scope_json'])
