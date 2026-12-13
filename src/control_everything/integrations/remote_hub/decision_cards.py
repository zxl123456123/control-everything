"""Versioned Feishu cards: one original message, durable closure and ordered edits."""

from datetime import datetime, timezone
import hashlib
import json
import re
import secrets
import uuid

from .identity import HubError


PREFIX = 'ce2:'
ORIGINAL, CLOSE, EDIT = (PREFIX + name + ':' for name in ('original', 'close', 'edit'))
PROTOCOL = 'control-everything.decision.v2'
ROUTE_KEYS = ('producer_id', 'channel_account_id', 'app_id', 'chat_id', 'project_id', 'device_id', 'generation')
REFS = ('wait_ref', 'grant_ref', 'card_ref')
CHOICES = ('plan_choice', 'implement_choice')
CHOICE_RESULTS = {
    'choose_desktop_1': ('桌面', 1), 'choose_desktop_2': ('桌面', 2),
    'choose_feishu_1': ('飞书', 1), 'choose_feishu_2': ('飞书', 2),
}
ACTIONS = {
    'plan_choice': {'choose'}, 'implement_choice': {'choose'}, 'clarify': set(),
    'release': {'release'}, 'acceptance': {'record', 'changes_requested', 'rejected', 'integrate'},
    'integration': {'integrate'}, 'window-check': {'feishu_window_check'},
}
PARAMS = {'choose': {'option_id'}, 'release': {'plan_hash'}, 'integrate': {'offer_id'},
          'feishu_window_check': {'challenge_id', 'nonce'}}
RESULTS = {
    'choose': '已记录选择，无法核实选项和处理端', 'other': '已提交新要求，等待重新拟定方案',
    'plan_other': '已提交新要求，等待重新拟定方案', 'clarify': '已收到补充说明',
    'release': '已确认按审核方案实施', 'record': '验收已通过，未授权推送',
    'changes_requested': '已要求修改', 'rejected': '本版未通过验收',
    'integrate': '已授权复测通过后推送到 develop', 'integrated': '已核实推送到 develop',
    'revoked': '原操作已失效', 'feishu_window_check': '此次窗口核验已处理',
}
HINT = '请到工作台 → 原事项 → 流程记录核对。'
LEASE, EDIT_LEASE, ATTEMPTS, DEDUP, EDIT_WINDOW = 60, 180, 5, 3600, 14 * 86400


def _encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def _digest(value):
    return hashlib.sha256(_encode(value).encode()).hexdigest()


def _route(config):
    return {key: config[key] for key in ROUTE_KEYS}


def _ref(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and all(ord(c) >= 32 for c in value)


def _require(condition):
    if not condition:
        raise HubError('invalid_decision_card', 400)


def _fields(value, keys):
    return type(value) is dict and set(value) == set(keys)


def _plain(value):
    return (_fields(value, ('tag', 'content')) and value['tag'] == 'plain_text'
            and isinstance(value['content'], str) and value['content'].strip() and '\0' not in value['content'])


def _validate(envelope):
    purpose = envelope.get('purpose')
    _require(isinstance(purpose, str) and purpose in ACTIONS)
    keys = {'purpose', 'route_ref', 'card', *REFS}
    identity = [envelope.get(k) for k in ('route_ref', 'wait_ref', 'grant_ref', 'purpose')]
    if purpose == 'window-check':
        keys.update(('challenge_id', 'nonce', 'expires_at'))
        identity.append(envelope.get('challenge_id'))
    elif purpose == 'integration':
        keys.add('offer_id')
        identity.append(envelope.get('offer_id'))
    _require(set(envelope) == keys and all(_ref(envelope[k]) for k in keys - {'card'})
             and envelope['card_ref'] == _digest(identity))
    card = envelope['card']
    _require(_fields(card, ('schema', 'config', 'header', 'body')) and card['schema'] == '2.0'
             and _fields(card['config'], ('update_multi',)) and card['config']['update_multi'] is True
             and _fields(card['header'], ('title',)) and _plain(card['header']['title'])
             and _fields(card['body'], ('elements',)))
    elements = card['body']['elements']
    _require(isinstance(elements, list) and 1 <= len(elements) <= 5
             and _fields(elements[0], ('tag', 'text')) and elements[0]['tag'] == 'div'
             and _plain(elements[0]['text']))
    actions = set()
    for button in elements[1:]:
        _require(_fields(button, ('tag', 'type', 'text', 'value')) and button['tag'] == 'button'
                 and button['type'] in ('primary', 'default', 'danger') and _plain(button['text']))
        value = button['value']
        _require(type(value) is dict and all(_ref(item) for item in value.values()))
        action = value.get('action')
        _require(action in ACTIONS[purpose] and set(value) == {'action'} | PARAMS.get(action, set()))
        if purpose == 'window-check':
            _require(all(value[k] == envelope[k] for k in ('challenge_id', 'nonce')))
        if purpose == 'integration':
            _require(value['offer_id'] == envelope['offer_id'])
        actions.add(value.get('option_id', action))
    _require(len(actions) == len(elements) - 1)
    if purpose == 'acceptance':
        _require(actions >= {'record', 'changes_requested', 'rejected'})
    elif purpose == 'release':
        # Release notices without a shareable reviewed summary have no callback.
        _require(len(actions) <= 1)
    else:
        _require(len(actions) == (2 if purpose in CHOICES else len(ACTIONS[purpose])))
    if purpose == 'window-check':
        try:
            expiry = datetime.fromisoformat(envelope['expires_at'])
            _require(expiry.tzinfo == timezone.utc)
            return expiry.timestamp()
        except (ValueError, OverflowError, OSError):
            raise HubError('invalid_decision_card', 400) from None
    return None


def _button(envelope, value):
    # The actual command and window nonce remain on the trusted side of the channel.
    return {'namespace': PROTOCOL, 'button_ref': _digest([envelope['card_ref'], value])}


def _display(envelope):
    card = envelope['card']
    elements = [dict(item, value=_button(envelope, item['value'])) if item['tag'] == 'button' else item
                for item in card['body']['elements']]
    return dict(card, body={'elements': elements})


def _read(db, device_id, prefix, ref, stage=1):
    return db.execute('SELECT * FROM automation_outbound_cards WHERE device_id=? AND flow_id=? '
                      'AND requirement_revision=?', (device_id, prefix + ref, stage)).fetchone()


def _insert(db, device, producer, prefix, ref, content, now, stage=1):
    db.execute('''INSERT INTO automation_outbound_cards
        (id,device_id,producer_id,flow_id,requirement_revision,card_json,created_at)
        VALUES(?,?,?,?,?,?,?)''', (uuid.uuid4().hex, device, producer, prefix + ref, stage, _encode(content), now))
    return _read(db, device, prefix, ref, stage)


def _stop(db, row, now, reason):
    db.execute('UPDATE automation_outbound_cards SET abandoned_at=?,last_failure=? WHERE id=? AND message_id IS NULL',
               (now, reason, row['id']))


def _state(row, now, duplicate=True, reason=None):
    result = {'id': row['id'], 'duplicate': duplicate}
    if reason is None and row['abandoned_at'] is not None:
        reason = row['last_failure']
    if reason == 'closed':
        return dict(result, state='closed')
    if reason:
        return dict(result, state='send_outcome_unknown' if reason == 'send_outcome_unknown' else 'unavailable',
                    reason=reason, hint=HINT)
    lease = EDIT_LEASE if row['flow_id'].startswith(EDIT) else LEASE
    leased = row['lease_id'] and row['leased_at'] > now - lease
    return dict(result, state='sent' if row['message_id'] else 'leased' if leased else 'pending')


def _matches(content, config):
    return content['route'] == _route(config) and content['producer_hash'] == config['token_sha256']


def _device(db, store, config):
    row = db.execute("SELECT account_id FROM devices WHERE device_id=? AND generation=? "
                     "AND state IN ('provisioned','online','offline')",
                     (config['device_id'], config['generation'])).fetchone()
    if row is None:
        raise HubError('mailbox_target_unavailable', 409)
    store.require_account_member(db, row['account_id'])


def _edit(db, original, marker, now, duplicate):
    content = json.loads(original['card_json'])
    envelope = content['envelope']
    result = json.loads(marker['card_json'])['update']
    ref, stage = result['card_ref'], marker['requirement_revision']
    existing = _read(db, original['device_id'], EDIT, ref, stage)
    expires = original['created_at'] + EDIT_WINDOW
    if existing:
        if not existing['message_id'] and expires <= now:
            _stop(db, existing, now, 'edit_expired')
            return _state(existing, now, reason='edit_expired')
        return _state(existing, now)
    if not original['message_id']:
        if not original['lease_id']:
            _stop(db, original, now, 'closed')
            return _state(marker, now, duplicate, 'closed')
        if original['leased_at'] + LEASE <= now:
            _stop(db, original, now, 'send_outcome_unknown')
            return _state(marker, now, duplicate, 'send_outcome_unknown')
        return _state(original, now, duplicate)
    if expires <= now or not envelope['card']['config']['update_multi']:
        return _state(marker, now, duplicate, 'edit_expired')
    kind = result['result_kind']
    if kind in CHOICE_RESULTS:
        # The validated original has one prompt followed by exactly two choice buttons.
        source, position = CHOICE_RESULTS[kind]
        option = envelope['card']['body']['elements'][position]['text']['content']
        label = f'{source}已选择「{option}」'
    else:
        label = RESULTS[kind]
    if stage == 2:
        label += ' · ' + result['result_ref']
    card = dict(envelope['card'], body={'elements': [
        {'tag': 'div', 'text': {'tag': 'plain_text', 'content': label + '\n' + HINT}}]})
    edit = _insert(db, original['device_id'], original['producer_id'], EDIT, ref, {
        'route': content['route'], 'producer_hash': content['producer_hash'], 'card': card,
        'expires': expires, 'update_message_id': original['message_id'],
    }, now, stage)
    return _state(edit, now, duplicate)


def _close(db, configs, device, update, now):
    _require(_fields(update, (*REFS, 'result_ref', 'result_kind')) and all(_ref(v) for v in update.values())
             and (update['result_kind'] in RESULTS or update['result_kind'] in CHOICE_RESULTS))
    ref = update['card_ref']
    stage = 2 if update['result_kind'] == 'integrated' else 1
    first = _read(db, device['device_id'], CLOSE, ref)
    if stage == 2:
        _require(re.fullmatch('[0-9a-f]{40}(?:[0-9a-f]{24})?', update['result_ref']))
        if not first or json.loads(first['card_json'])['update']['result_kind'] != 'integrate':
            raise HubError('decision_update_pending', 409)
    original = _read(db, device['device_id'], ORIGINAL, ref)
    marker = _read(db, device['device_id'], CLOSE, ref, stage)
    if original:
        content = json.loads(original['card_json'])
        if not any(_matches(content, config) for config in configs):
            _stop(db, original, now, 'route_changed')
            return _state(original, now, reason='route_changed')
        envelope = content['envelope']
        if any(envelope[k] != update[k] for k in REFS):
            raise HubError('decision_update_changed', 409)
        allowed = {button['value']['action'] for button in envelope['card']['body']['elements'][1:]}
        if envelope['purpose'] in CHOICES:
            allowed.update(('other', 'plan_other'))
            allowed.update(CHOICE_RESULTS)
        if envelope['purpose'] in ('clarify', 'release'):
            # A desktop decision can close a notice that has no Feishu button.
            allowed.add(envelope['purpose'])
        if 'integrate' in allowed:
            allowed.add('integrated')
        _require(update['result_kind'] in allowed | {'revoked'})
    elif update['result_kind'] in CHOICE_RESULTS:
        # A close can race registration. Only suppress a matching choice on this device.
        _require(any(ref == _digest([_digest(_route(config)), update['wait_ref'], update['grant_ref'], purpose])
                     for config in configs for purpose in CHOICES))
    frozen = {'generation': device['generation'], 'update': update}
    if marker and json.loads(marker['card_json']) != frozen:
        raise HubError('decision_update_changed', 409)
    if stage == 2 and any(json.loads(first['card_json'])['update'][k] != update[k] for k in REFS):
        raise HubError('decision_update_changed', 409)
    duplicate = marker is not None
    if not marker:
        # An early tombstone has no producer. It is never eligible for delivery.
        marker = _insert(db, device['device_id'], original['producer_id'] if original else '',
                         CLOSE, ref, frozen, now, stage)
    return _edit(db, original, marker, now, duplicate) if original else _state(marker, now, duplicate, 'closed')


def _retry_failure(row, now):
    if (row['flow_id'].startswith(ORIGINAL) and row['first_attempt_at'] is not None
            and now + LEASE >= row['first_attempt_at'] + DEDUP):
        return 'send_outcome_unknown'
    if row['send_attempts'] >= ATTEMPTS:
        return 'send_attempts_exhausted'
    return None


def _status(db, configs, device, refs, now):
    """Report a registered original without claiming it or rebuilding its content."""
    _require(_fields(refs, (*REFS, 'route_ref')) and all(_ref(v) for v in refs.values()))
    row = _read(db, device['device_id'], ORIGINAL, refs['card_ref'])
    missing = {'id': None, 'state': 'unavailable', 'reason': 'card_not_found'}
    if not row:
        return missing
    content = json.loads(row['card_json'])
    if any(content['envelope'][k] != v for k, v in refs.items()):
        return missing
    if not any(_matches(content, config) for config in configs):
        return dict(missing, reason='route_changed')
    state = _state(row, now)
    if content['expires'] is not None and content['expires'] <= now:
        state = _state(row, now, reason='challenge_expired')
    elif state['state'] == 'pending':
        # A producer may go offline after its last attempt. Do not wait for another poll.
        state = _state(row, now, reason=_retry_failure(row, now))
    return {k: state[k] for k in ('id', 'state', 'reason') if k in state}


def enqueue(mailbox, producers, token, envelope):
    with mailbox.store.transaction() as db:
        device = mailbox._control(db, token)
        now = mailbox.store.clock()
        configs = producers.for_device(device['device_id'], device['generation'])
        if set(envelope) == {'decision_status'}:
            return _status(db, configs, device, envelope['decision_status'], now)
        if set(envelope) == {'decision_update'}:
            return _close(db, configs, device, envelope['decision_update'], now)
        expires = _validate(envelope)
        configs = [c for c in configs if _digest(_route(c)) == envelope['route_ref']]
        if len(configs) != 1:
            raise HubError('producer_unavailable', 409)
        config, = configs
        ref = envelope['card_ref']
        closed = _read(db, device['device_id'], CLOSE, ref)
        if closed:
            frozen = json.loads(closed['card_json'])
            if (device['generation'] != frozen['generation']
                    or any(envelope[k] != frozen['update'][k] for k in REFS)):
                raise HubError('decision_update_changed', 409)
            return _state(closed, now, reason='closed')
        previous = _read(db, device['device_id'], ORIGINAL, ref)
        content = {'envelope': envelope, 'route': _route(config), 'producer_hash': config['token_sha256'],
                   'expires': expires}
        if previous:
            if json.loads(previous['card_json']) != content:
                raise HubError('decision_card_changed', 409)
            if expires is not None and expires <= now:
                return _state(previous, now, reason='challenge_expired')
            return _state(previous, now)
        if expires is not None and expires <= now:
            raise HubError('challenge_expired', 409)
        original = _insert(db, device['device_id'], config['producer_id'], ORIGINAL, ref, content, now)
        return _state(original, now, False)


def _producer(producers, token, body, *, lookup=False):
    keys = {'producer_id', 'protocol', 'chat_id', 'app_id', 'channel_account_id'}
    if lookup:
        keys.add('message_id')
    _require(_fields(body, keys) and body['protocol'] == PROTOCOL and all(_ref(v) for v in body.values()))
    config = producers.authenticate(body['producer_id'], token)
    if any(body[k] != config[k] for k in ('chat_id', 'app_id', 'channel_account_id')):
        raise HubError('producer_chat_forbidden', 403)
    return config


def claim(mailbox, producers, token, body):
    config = _producer(producers, token, body)
    with mailbox.store.transaction() as db:
        _device(db, mailbox.store, config)
        now = mailbox.store.clock()
        rows = db.execute('''SELECT * FROM automation_outbound_cards WHERE producer_id=? AND device_id=?
            AND (flow_id GLOB 'ce2:original:*' OR flow_id GLOB 'ce2:edit:*')
            AND message_id IS NULL AND abandoned_at IS NULL
            AND (lease_id IS NULL OR leased_at <= ?)
            ORDER BY created_at,requirement_revision,id''',
            (config['producer_id'], config['device_id'], now - LEASE))
        for row in rows:
            edit = row['flow_id'].startswith(EDIT)
            if edit and row['lease_id'] and row['leased_at'] + EDIT_LEASE > now:
                continue
            content = json.loads(row['card_json'])
            ref = row['flow_id'].split(':', 2)[2]
            if not _matches(content, config):
                _stop(db, row, now, 'route_changed')
                continue
            if not edit and _read(db, config['device_id'], CLOSE, ref):
                _stop(db, row, now, 'send_outcome_unknown' if row['lease_id'] else 'closed')
                continue
            if content['expires'] is not None and content['expires'] <= now:
                _stop(db, row, now, 'edit_expired' if edit else 'challenge_expired')
                continue
            if edit and row['requirement_revision'] == 2:
                prior = _read(db, config['device_id'], EDIT, ref)
                if not prior or not prior['message_id']:
                    if prior and prior['abandoned_at'] is not None:
                        _stop(db, row, now, 'prior_edit_failed')
                    continue
            failure = _retry_failure(row, now)
            if failure:
                _stop(db, row, now, failure)
                continue
            lease = secrets.token_urlsafe(32)
            db.execute('''UPDATE automation_outbound_cards SET lease_id=?,leased_at=?,
                       send_attempts=send_attempts+1,first_attempt_at=coalesce(first_attempt_at,?) WHERE id=?''',
                       (lease, now, now, row['id']))
            result = {'id': row['id'], 'lease_id': lease}
            if edit:
                return dict(result, card=content['card'], update_message_id=content['update_message_id'])
            return dict(result, card=_display(content['envelope']))
    return None


def mark(db, store, config, row, message_id):
    content = json.loads(row['card_json'])
    _device(db, store, config)
    if (not row['flow_id'].startswith((ORIGINAL, EDIT)) or not _matches(content, config)
            or row['last_failure'] == 'route_changed'
            or not re.fullmatch('om_[A-Za-z0-9_-]+', message_id)
            or (row['flow_id'].startswith(EDIT) and content['update_message_id'] != message_id)
            or row['message_id'] not in (None, message_id)):
        raise HubError('outbound_card_changed', 409)
    if row['message_id'] is None:
        if row['flow_id'].startswith(ORIGINAL) and db.execute(
                """SELECT 1 FROM automation_outbound_cards WHERE producer_id=? AND device_id=?
                   AND message_id=? AND flow_id GLOB 'ce2:original:*'""",
                (config['producer_id'], config['device_id'], message_id)).fetchone():
            raise HubError('outbound_card_changed', 409)
        db.execute('UPDATE automation_outbound_cards SET message_id=?,abandoned_at=NULL,last_failure=NULL '
                   'WHERE id=?', (message_id, row['id']))
        if row['flow_id'].startswith(ORIGINAL):
            ref = content['envelope']['card_ref']
            original = _read(db, row['device_id'], ORIGINAL, ref)
            for stage in (1, 2):
                marker = _read(db, row['device_id'], CLOSE, ref, stage)
                if marker:
                    _edit(db, original, marker, store.clock(), False)
    return {'id': row['id'], 'state': 'sent'}


def _original(db, config, message_id):
    rows = db.execute("""SELECT card_json FROM automation_outbound_cards WHERE producer_id=? AND device_id=?
        AND message_id=? AND flow_id GLOB 'ce2:original:*' LIMIT 2""",
        (config['producer_id'], config['device_id'], message_id)).fetchall()
    if not rows:
        return None
    content = json.loads(rows[0]['card_json'])
    if len(rows) != 1 or not _matches(content, config):
        raise HubError('decision_card_unavailable', 409)
    return content


def lookup(mailbox, producers, token, body):
    config = _producer(producers, token, body, lookup=True)
    with mailbox.store.transaction() as db:
        _device(db, mailbox.store, config)
        content = _original(db, config, body['message_id'])
        if not content:
            # A reply can arrive between the SDK send and the producer's receipt.
            if db.execute("""SELECT 1 FROM automation_outbound_cards WHERE device_id=? AND producer_id=?
                    AND flow_id GLOB 'ce2:original:*' AND message_id IS NULL AND abandoned_at IS NULL
                    AND lease_id IS NOT NULL AND leased_at>? AND json_extract(card_json,'$.envelope.route_ref')=?""",
                    (config['device_id'], config['producer_id'], mailbox.store.clock() - LEASE,
                     _digest(_route(config)))).fetchone():
                raise HubError('decision_receipt_pending', 409)
            return None
        envelope = content['envelope']
        closed = _read(db, config['device_id'], CLOSE, envelope['card_ref'])
        return {'protocol': PROTOCOL, 'purpose': envelope['purpose'], 'closed': closed is not None}


def _reply(envelope, text):
    purpose = envelope['purpose']
    _require(isinstance(text, str) and text.strip() and len(text) <= 2000 and '\0' not in text)
    if purpose == 'clarify':
        return {'action': 'clarify', 'text': text.strip()}
    match = re.fullmatch(r'其他\s*[+＋]\s*(.+)', text.strip(), re.S)
    _require(purpose in CHOICES and match and match[1].strip())
    return {'action': 'plan_other', 'text': match[1].strip()}


def receive_decision(mailbox, config, source, body):
    reply = body.get('reply_v2')
    if 'reply_v2' in body:
        _require(_fields(reply, ('parent_message_id', 'text')) and _ref(reply['parent_message_id'])
                 and body['event_id'] == body['message_id'] != reply['parent_message_id'])
        origin = reply['parent_message_id']
    else:
        value = body['decision_v2']
        _require(_fields(value, ('namespace', 'button_ref')) and value['namespace'] == PROTOCOL
                 and _ref(value['button_ref']) and body['event_id'] != body['message_id'])
        origin = body['message_id']
    with mailbox.store.transaction() as db:
        content = _original(db, config, origin)
        if not content:
            raise HubError('decision_receipt_pending', 409)
        envelope = content['envelope']
        if reply:
            action = _reply(envelope, reply['text'])
        else:
            actions = [el['value'] for el in envelope['card']['body']['elements'][1:]
                       if _button(envelope, el['value']) == value]
            if len(actions) != 1:
                raise HubError('decision_card_unavailable', 409)
            action, = actions
        payload = dict(_route(config), **{k: envelope[k] for k in (*REFS, 'purpose', 'route_ref')},
                       kind='feishu_window_check' if envelope['purpose'] == 'window-check' else 'feishu_decision',
                       event_id=body['event_id'], actor_open_id=body['actor_open_id'],
                       message_id=body['message_id'], origin_message_id=origin, action=action)
        if reply:
            payload.update(reply_id=body['message_id'], parent_message_id=origin)
        if (_read(db, config['device_id'], CLOSE, envelope['card_ref'])
                or (content['expires'] is not None and content['expires'] <= mailbox.store.clock())):
            # Only an identical source event may recover a previously lost transport receipt.
            if not db.execute('SELECT 1 FROM automation_inbox WHERE source=? AND event_id=?',
                              (source, body['event_id'])).fetchone():
                raise HubError('decision_card_closed', 409)
        return mailbox.receive(config['device_id'], config['generation'], source,
                               body['event_id'], payload, connection=db)
