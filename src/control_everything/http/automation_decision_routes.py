"""Desktop-only decision endpoint and ephemeral, window-bound proof."""
from datetime import datetime, timedelta, timezone
import hashlib
import re
import secrets
import threading
import time

from control_everything.http.workbench_remote import local_control_allowed
from control_everything.input_validation import ProfileError
from control_everything.integrations.remote_connector import ConnectorError
from control_everything.sessions.source import canonical_uuid
from control_everything.workspace.automation_decision_channel import DecisionBridge, button, envelope
from control_everything.workspace.automation_decision_grants import forbidden, require_current
from control_everything.workspace.automation_decisions import (
    Decision, current_decision, preflight, submit_decision, validate_command)
from control_everything.workspace.native_progress import body_fields, fail
from control_everything.workspace.store import WorkspaceError


PATH = re.compile(r'/api/workspace/tasks/([^/]+)/automation-decision(?:/(status|identity|offer))?\Z')


def _digest(value):
    if type(value) is not str or not re.fullmatch('[0-9a-f]{64}', value):
        forbidden()
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def _device_key(device):
    if device:
        return tuple(device.get(k) for k in ('hub_origin','device_id','generation','credential_revision'))
    return None


class WindowProofs:
    def __init__(self, bridge, account):
        self.bridge = bridge
        self.account = account
        self._lock = threading.Lock()
        self._pending = {}

    def reset(self):
        with self._lock:
            self._pending.clear()

    def _valid(self, record, device):
        return (record['deadline'] > time.monotonic() and self.account() is record['account']
                and device and _device_key(device) == record['device']
                and any(r['route_ref'] == record['route_ref'] for r in device['routes']))

    def _current(self, ref, principal, *, identifying=False):
        with self.bridge.service.store.connection() as db:
            db.execute('BEGIN')
            grant, _, _ = require_current(db, ref, principal if not identifying else
                                          lambda g, d: g['mode'] == 'named', self.bridge.snapshot())
        return grant

    def begin(self, ref, proof_hash):
        _digest(proof_hash)
        epoch = self.account()
        device = self.bridge.refresh()
        if epoch is None or not device or not self.bridge.send:
            forbidden()
        grant = self._current(ref, None, identifying=True)
        challenge, nonce = secrets.token_hex(16), secrets.token_hex(32)
        code = f'{secrets.randbelow(1000000):06d}'
        expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
        card = envelope(grant, 'window-check', '核验工作台窗口',
                        f'事项 {ref["task_id"][:8]} · 请核对本机代码 {code}。只确认当前窗口，不批准任务。五分钟内有效。',
                        [button('确认此窗口', 'feishu_window_check', challenge_id=challenge, nonce=nonce)],
                        nonce=nonce, challenge_id=challenge, expires_at=expires)
        record = {'ref':ref, 'proof':proof_hash, 'account':epoch, 'device':_device_key(device),
                  'route_ref':grant['route_ref'], 'nonce':_digest(nonce), 'card':card['card_ref'],
                  'deadline':time.monotonic()+300, 'confirmed':False}
        with self._lock:
            self._pending = {k:v for k,v in self._pending.items() if self._valid(v, device)}
            self._pending[challenge] = record
        try:
            result = self.bridge.send(card)
            device = self.bridge.refresh()
            if not result or result.get('state') not in ('pending', 'leased', 'sent'):
                raise ProfileError('decision_channel_unavailable', status=503)
            self._current(ref, None, identifying=True)
            with self._lock:
                if not self._valid(record, device) or self._pending.get(challenge) is not record:
                    forbidden()
        except Exception:
            with self._lock:
                self._pending.pop(challenge, None)
            raise
        return {'challenge_id':challenge, 'code':code, 'expires_at':expires}

    def receive(self, principal):
        payload = principal.payload
        action = payload['action']
        if (payload.get('purpose') != 'window-check' or set(action) != {'action','challenge_id','nonce'}
                or action['action'] != 'feishu_window_check' or not isinstance(action['challenge_id'], str)
                or 'reply_id' in payload):
            return
        challenge = action['challenge_id']
        with self._lock:
            record = self._pending.get(challenge)
            if (not record or record['confirmed'] or record['card'] != payload.get('card_ref')
                    or record['nonce'] != _digest(action['nonce']) or not self._valid(record, principal.device())):
                return
        principal.refresh()
        self._current(record['ref'], principal)
        with self._lock:
            if self._pending.get(challenge) is record and self._valid(record, principal.device()):
                record['confirmed'] = True

    def ticket_ref(self, ticket):
        hashed = _digest(ticket)
        with self._lock:
            return next((r['ref'] for r in self._pending.values() if r.get('ticket') == hashed
                         and self._valid(r, self.bridge.snapshot())), None)

    def ticket(self, ticket, ref):
        return self.ticket_ref(ticket) == ref

    def identity(self, task_id, body, ticket):
        action = body.get('action') if type(body) is dict else None
        if action == 'begin':
            body_fields(body, ('action','ref','window_proof_hash'))
            _check_ref(task_id, body['ref'])
            return 200, self.begin(body['ref'], body['window_proof_hash'])
        if action not in ('redeem','close'):
            raise ProfileError('invalid_window_action')
        body_fields(body, ('action','challenge_id'), ('window_proof',))
        challenge = body['challenge_id']
        if not isinstance(challenge, str):
            forbidden()
        with self._lock:
            record = self._pending.get(challenge)
            if not record or record['ref']['task_id'] != task_id:
                forbidden()
            if not (action == 'close' and ticket and record.get('ticket') == _digest(ticket)):
                if _digest(body.get('window_proof')) != record['proof']:
                    forbidden()
            if action == 'close':
                del self._pending[challenge]
                return 200, {'closed':True}
            if 'ticket' in record or not self._valid(record, self.bridge.snapshot()):
                forbidden()
            if not record['confirmed']:
                return 202, {'pending':True}
        device = self.bridge.refresh()
        self._current(record['ref'], None, identifying=True)
        with self._lock:
            if (self._pending.get(challenge) is not record or 'ticket' in record
                    or not self._valid(record, device)):
                forbidden()
            token = secrets.token_hex(32)
            record.update(ticket=_digest(token), deadline=time.monotonic()+300)
        return 200, {'ticket':token}


class LocalPrincipal:
    channel = 'desktop'

    def __init__(self, windows, ticket=None):
        self.windows, self.session = windows, ticket

    @property
    def can_identify(self):
        return bool(self.windows and self.windows.account() is not None and self.device())

    def device(self):
        return self.windows.bridge.snapshot() if self.windows else None

    def refresh(self):
        if self.session:
            self.windows.bridge.refresh()

    def sync_failed(self, card_ref):
        return bool(self.windows and card_ref in self.windows.bridge.sync_failures)

    def __call__(self, grant, device):
        if grant['mode'] == 'local':
            return not self.session
        return bool(self.windows and self.session and self.windows.ticket(self.session, grant['ref']))


def attach(server, worker):
    connector, account = getattr(server, 'remote_connector', None), getattr(server, 'desktop_account', None)
    bridge = DecisionBridge(server.workspace, worker)
    if connector:
        bridge.snapshot = getattr(connector, 'decision_snapshot', bridge.snapshot)
        bridge.refresh = getattr(connector, 'refresh_decision_context', bridge.refresh)
        bridge.send = connector.publish_waiting_card
        worker.consumer.current_binding = connector.current_binding
        worker.consumer.on_wait = bridge.send
        connector.on_mailbox = worker.wake
    worker.consumer.queue.decisions = bridge
    windows = WindowProofs(bridge, getattr(account, 'decision_context', lambda:None))
    bridge.window_check = windows.receive
    server.decision_windows = windows


def detach(server, worker):
    windows = server.__dict__.pop('decision_windows', None)
    if windows:
        windows.reset()
        connector = getattr(server, 'remote_connector', None)
        if connector and getattr(connector, 'on_mailbox', None) == worker.wake:
            connector.on_mailbox = None
        worker.consumer.on_wait = None
        worker.consumer.current_binding = None
        windows.bridge.send = None


def _check_ref(task_id, ref):
    if (not isinstance(ref, dict) or ref.get('task_id') != task_id
            or type(ref.get('flow_id')) is not str or not ref['flow_id']):
        raise ProfileError('invalid_decision')


def _request(handler, task_id, action, write):
    server = handler.server
    service = server.workspace
    if not service:
        raise ProfileError('workspace_unavailable', status=503)
    tickets = handler.headers.get_all('X-CE-Decision-Session', [])
    if len(tickets) > 1:
        forbidden()
    ticket = tickets[0] if tickets else None
    windows = getattr(server, 'decision_windows', None)
    principal = LocalPrincipal(windows, ticket)
    if action == 'identity':
        if not windows:
            raise ProfileError('decision_channel_unavailable', status=503)
        return windows.identity(task_id, handler.read_json_body(max_bytes=8192, strict=True), ticket)
    if not write:
        with service.store.connection() as db:
            db.execute('BEGIN')
            original = windows.ticket_ref(ticket) if ticket is not None and windows else None
            if ticket is not None and (not original or original['task_id'] != task_id):
                forbidden()
            result = current_decision(db, task_id, principal, original=original)
            return 200, result
    body = handler.read_json_body(max_bytes=65536, strict=True)
    if action == 'offer':
        body_fields(body, ('ref',))
        _check_ref(task_id, body['ref'])
        return 200, preflight(service, principal, body['ref'])
    validate_command(task_id, body, status=action == 'status')
    with service.store.connection() as db:
        db.execute('BEGIN')
        previous = Decision(principal, body).lookup(db, status=action == 'status')
    if previous:
        return (409 if previous['disposition']=='handled' and not action else 200), previous
    if action == 'status':
        return 200, {'ref':body['ref'], 'disposition':'unknown', 'result_ref':None}
    worker = server.automation_consumer_service
    if body['ref'].get('kind') == 'acceptance':
        result = submit_decision(principal, body, service=service)
        if worker:
            worker.wake()
    elif worker:
        result = worker.decide(principal, body)
    else:
        raise ProfileError('automation_consumer_unavailable', status=503)
    return (409 if result['disposition']=='handled' else 200), result


def handle(handler, path, *, write):
    match = PATH.fullmatch(path.path)
    if not match:
        return False
    if not local_control_allowed(handler, write=write) or handler.headers.get_all('X-Session-Client', []) != ['panel']:
        handler.reject(403, 'local_control_required')
        return True
    try:
        if path.query or match[2] and not write:
            raise ValueError('invalid_request')
        status, value = _request(handler, canonical_uuid(match[1]), match[2], write)
        handler.reply(status, value)
    except (ProfileError, WorkspaceError) as error:
        handler.profile_error(error)
    except ConnectorError as error:
        handler.reject(error.status or 503, error.code)
    except (UnicodeError, TypeError, ValueError):
        handler.reject(400, 'invalid_request')
    return True
