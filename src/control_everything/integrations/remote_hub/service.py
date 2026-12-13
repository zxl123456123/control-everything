"""Member, enrollment, routing and revocation operations behind the HTTP boundary."""

import base64
import hmac
import json
import logging
import re
import secrets
import sqlite3
import threading
import uuid
from urllib.parse import parse_qs, urlsplit

from .identity import HubError, Identity, public_key_fingerprint
from .automation_mailbox import AutomationMailbox
from .automation_producer import AutomationProducers, clarification_marker, clarification_route, valid_plan_choice
from .automation_identity_send import AutomationIdentitySend
from . import decision_cards
from .provisioning import validate_new_account
from .sessions import BrowserSessions
from .store import ONLINE_WINDOW, RECOVERABLE, public_device


_ACCEPTANCE_EDIT = 'acceptance-edit:'
_EDIT_LEASE_SECONDS = 180
_CARD_LEASE_SECONDS = 60
_CARD_SEND_ATTEMPTS = 5
_CREATE_DEDUP_SECONDS = 3600
_CARD_UPDATE_WINDOW = 14 * 24 * 60 * 60


def _card_state(row, now):
    if row['message_id']:
        return 'sent'
    if row['abandoned_at'] is not None:
        return 'send_outcome_unknown' if row['last_failure'] == 'send_outcome_unknown' else 'abandoned'
    if row['lease_id']:
        window = _EDIT_LEASE_SECONDS if str(row['flow_id']).startswith(_ACCEPTANCE_EDIT) else _CARD_LEASE_SECONDS
        if row['leased_at'] is not None and row['leased_at'] > now - window:
            return 'leased'
    return 'pending'


def _updated_acceptance_card(original, decision, sha):
    title = '已集成 develop' if sha else '已批准'
    description = ('候选副本与 develop 目标副本复测均已通过。\n'
                   f'远端 develop 已确认提交 `{sha}`。' if sha else
                   '批准已记录。候选和目标复测通过后将集成 develop。'
                   if decision.startswith('integrate-') else '这次交付的批准已记录。')
    header = original.get('header')
    original_title = header.get('title') if type(header) is dict else None
    label = original_title.get('content') if type(original_title) is dict else None
    header = {'template': 'green', 'title': {'tag': 'plain_text', 'content': title}}
    if isinstance(label, str) and label.startswith('确认集成 · '):
        header['subtitle'] = {'tag': 'plain_text', 'content': label.removeprefix('确认集成 · ')}
    return {'schema': '2.0', 'config': {'update_multi': True}, 'header': header,
            'body': {'elements': [{'tag': 'markdown', 'content': description}]}}


def _card_identity(card):
    elements = ((card or {}).get('body') or {}).get('elements') if type(card) is dict else None
    if type(card) is not dict or card.get('schema') != '2.0' or not isinstance(elements, list):
        raise HubError('invalid_waiting_card', 400)
    marker = clarification_marker(card)
    if marker:
        return 'clarify:' + marker['flow_id'] + ':' + marker['decision_id'], marker['requirement_revision']
    for element in elements:
        if type(element) is dict and element.get('tag') == 'button' and valid_plan_choice(element.get('value')):
            choice = element['value']
            return 'plan-choice:' + choice['flow_id'] + ':' + choice['decision_id'], choice['requirement_revision']
    button = elements[1] if len(elements) > 1 else None
    value = button.get('value') if type(button) is dict else None
    text = lambda key: isinstance(value.get(key), str) and 1 <= len(value[key]) <= 256
    plan = {'namespace', 'task_id', 'flow_id', 'requirement_revision', 'choice'}
    blocked = {'namespace', 'task_id', 'flow_id', 'requirement_revision', 'reason'}
    stage = {'namespace', 'task_id', 'flow_id', 'requirement_revision', 'step_id', 'wait_revision', 'action'}
    acceptance = {'namespace', 'decision_id', 'task_id', 'delivery_id', 'flow_id',
                  'expected_revision', 'progress_revision', 'verdict'}
    if type(value) is not dict:
        raise HubError('invalid_waiting_card', 400)
    if (set(value) == stage and value['namespace'] == 'control-everything.automation.v1'
            and value.get('action') in ('retry', 'cancel') and text('task_id') and text('flow_id') and text('step_id')
            and type(value['wait_revision']) is int and value['wait_revision'] > 0
            and type(value['requirement_revision']) is int and value['requirement_revision'] >= 0):
        wait = [value['flow_id'], value['step_id'], value['wait_revision']]
        return 'stage-wait:' + json.dumps(wait, separators=(',', ':')), value['requirement_revision']
    if (set(value) in (plan, plan | {'decision_id'}) and value['namespace'] == 'control-everything.automation.v1'
            and value['choice'] == '按已审方案实现' and text('task_id') and text('flow_id')
            and type(value['requirement_revision']) is int and value['requirement_revision'] >= 0):
        if 'decision_id' in value:
            if not text('decision_id'):
                raise HubError('invalid_waiting_card', 400)
            return 'plan-release:' + value['flow_id'] + ':' + value['decision_id'], value['requirement_revision']
        return value['flow_id'], value['requirement_revision']
    if (set(value) == acceptance and value['namespace'] == 'control-everything.automation.v1'
            and value['verdict'] == 'approved' and all(text(key) for key in ('decision_id', 'task_id', 'delivery_id', 'flow_id'))
            and type(value['expected_revision']) is int and value['expected_revision'] >= 0
            and type(value['progress_revision']) is int and value['progress_revision'] >= 0):
        return 'acceptance:' + value['flow_id'], value['expected_revision']
    if (set(value) == blocked and value['namespace'] == 'control-everything.automation.v1'
            and value['reason'] in ('integration_target_required', 'integration_retest_failed',
                                    'repair_budget_exhausted', 'verification_not_configured',
                                    'acceptance_rejected', 'human_decision_required', 'plan_revision_limit',
                                    'requirement_changed', 'independent_review_required',
                                    'project_directory_changed', 'project_unavailable',
                                    'verification_evidence_invalid', 'invalid_code_review',
                                    'model_unobserved', 'model_mismatch', 'verification_unknown',
                                    'verification_checker_unavailable', 'read_only_result_unverified',
                                    'verification_callback_unavailable', 'automation_delivery_unverified',
                                    'automation_project_busy', 'invalid_planning_result',
                                    'automation_plan_changed', 'read_only_launch_args_unsupported',
                                    'read_only_command_override_unsupported', 'command_rejected')
            and text('task_id') and text('flow_id')
            and type(value['requirement_revision']) is int and value['requirement_revision'] >= 0):
        prefix = {'integration_retest_failed': 'failure', 'repair_budget_exhausted': 'budget',
                  'verification_not_configured': 'verify', 'acceptance_rejected': 'rejected',
                  'human_decision_required': 'decision', 'plan_revision_limit': 'revision',
                  'requirement_changed': 'changed', 'independent_review_required': 'review',
                  'project_directory_changed': 'directory', 'project_unavailable': 'unavailable',
                  'verification_evidence_invalid': 'evidence', 'invalid_code_review': 'invalid',
                  'model_unobserved': 'unobserved', 'model_mismatch': 'mismatch',
                  'verification_unknown': 'unknown',
                  'verification_checker_unavailable': 'checker',
                  'read_only_result_unverified': 'readonly',
                  'verification_callback_unavailable': 'callback',
                  'automation_delivery_unverified': 'unpublished',
                  'automation_project_busy': 'busy',
                  'invalid_planning_result': 'planning',
                  'automation_plan_changed': 'planchanged',
                  'read_only_launch_args_unsupported': 'launch',
                  'read_only_command_override_unsupported': 'override',
                  'command_rejected': 'deny'}.get(value['reason'], 'target')
        return prefix + ':' + value['flow_id'], value['requirement_revision']
    raise HubError('invalid_waiting_card', 400)


class RemoteHubService:
    def __init__(self, store, identities, verifier, provisioner, *, public_origin, route_proof,
                 ssh_host, ssh_host_key, ssh_port=2223, admin_subjects=(), channel_probe=None, user_directory=None, user_provisioning=None,
                 automation_producers=(), static_paths=(), document_paths=("/studio", "/workspace", "/workspace-admin", "/news", "/sessions", "/progress")):
        parsed = urlsplit(public_origin)
        if parsed.scheme != "https" or parsed.netloc != parsed.hostname or parsed.path or not route_proof:
            raise ValueError("invalid_hub_origin_or_proof")
        self.store, self.identities, self.verifier, self.provisioner = store, identities, verifier, provisioner
        self.public_origin, self.route_proof = public_origin, route_proof
        self.ssh_host, self.ssh_host_key, self.ssh_port = ssh_host, ssh_host_key, ssh_port
        self.admin_subjects = frozenset(admin_subjects)
        self.user_directory = user_directory
        self.user_provisioning = user_provisioning
        self.sessions = BrowserSessions(store, public_origin)
        self.automation_mailbox = AutomationMailbox(store)
        self.automation_producers = AutomationProducers(automation_producers)
        self.automation_identity_send = AutomationIdentitySend(store, self.automation_mailbox, self.automation_producers)
        self.channel_probe = channel_probe
        self.static_paths, self.document_paths = frozenset(static_paths), frozenset(document_paths)
        self._limits, self._limit_lock = {}, threading.Lock()

    def limit(self, key, maximum=30, window=60):
        now = self.store.clock()
        with self._limit_lock:
            times = [value for value in self._limits.get(key, ()) if value > now - window]
            if len(times) >= maximum:
                raise HubError("rate_limited", 429)
            if len(self._limits) > 4096:
                self._limits = {name: values for name, values in self._limits.items() if values and values[-1] > now - window}
            times.append(now)
            self._limits[key] = times

    def require_internal(self, proof):
        if not isinstance(proof, str) or not hmac.compare_digest(self.route_proof, proof):
            raise HubError("untrusted_proxy", 403)

    def browser_identity(self, token, trusted_sub, proof):
        self.require_internal(proof)
        if not trusted_sub:
            raise HubError("invalid_identity", 401)
        return self.identities.authenticate(token, "browser", trusted_sub)

    def require_member(self, identity):
        with self.store.transaction() as db:
            self.store.require_member(db, identity)

    def is_admin(self, identity):
        """Configured administrator pair, or any identity linked to the same internal account as one."""
        if (identity.issuer, identity.sub) in self.admin_subjects:
            return True
        with self.store.transaction() as db:
            return self._admin_check(db, identity.issuer, identity.sub)

    def _admin_check(self, db, issuer, sub):
        if (issuer, sub) in self.admin_subjects:
            return True
        account = self.store.lookup_account(db, issuer, sub)
        return account is not None and account in self.store.admin_accounts(db, self.admin_subjects)

    def desktop_identity(self, identity):
        membership = self.store.member_status(identity)
        return {"account": {"issuer": identity.issuer, "sub": identity.sub, "name": identity.name or identity.sub},
                "member_active": membership == "active",
                "membership": membership,
                "admin": self.is_admin(identity)}

    def session(self, identity, cookie):
        csrf, set_cookie = self.sessions.open(identity, cookie)
        membership = self.store.member_status(identity)
        device = self.store.own_device(identity)
        shown = public_device(device) if device else None
        if shown:
            shown["state"] = self._effective_state(device)
        return {"account": {"sub": identity.sub, "name": identity.name or identity.sub}, "membership": membership,
                "admin": self.is_admin(identity),
                "device": shown, "csrf": csrf, "session_changed": bool(set_cookie)}, set_cookie

    def create_invitation(self, identity):
        if not self.is_admin(identity):
            raise HubError("admin_required", 403)
        self.limit((identity.issuer, identity.sub, "invitation"), 10)
        return {"invitation": self.store.create_invitation(), "expires_in": 86400}

    @staticmethod
    def _check_pagination(limit, offset):
        if type(limit) is not int or not 1 <= limit <= 100 or type(offset) is not int or not 0 <= offset <= 2147483647:
            raise HubError("invalid_pagination", 400)

    def admin_members(self, identity, limit=25, offset=0):
        if not self.is_admin(identity):
            raise HubError("admin_required", 403)
        self._check_pagination(limit, offset)
        directory = self.user_directory
        # The identity-provider read stays outside the database transaction.
        listed = directory.page(limit, offset) if directory is not None else None
        issuer = directory.issuer if directory is not None else identity.issuer
        with self.store.transaction() as db:
            # Without a directory, list only the members this hub already knows (activated or
            # disabled); registered-but-unactivated accounts are invisible.
            accounts, total = listed if listed is not None else self._hub_members(db, issuer, limit, offset)
            items = []
            for account in accounts:
                owner = (issuer, account["sub"])
                owner_account = self.store.lookup_account(db, *owner)
                member = db.execute("SELECT status FROM members WHERE account_id=?", (owner_account,)).fetchone()
                device = db.execute("SELECT device_id,name,state,last_heartbeat FROM devices WHERE account_id=? AND state!='revoked'", (owner_account,)).fetchone()
                current = {key: device[key] for key in ("device_id", "name", "state")} if device else None
                if current and current["state"] == "online" and (device["last_heartbeat"] is None or self.store.clock() - device["last_heartbeat"] > 45):
                    current["state"] = "offline"
                items.append({"account": account, "membership": member[0] if member else "inactive",
                              "admin": self._admin_check(db, *owner), "device": current})
        result = {"items": items, "total": total, "limit": limit, "offset": offset,
                  "account_creation_available": self.user_provisioning is not None}
        if self.user_directory is None:
            result["source"] = "hub_members"
        return result

    def _require_active_admin(self, db, identity):
        if not self._admin_check(db, identity.issuer, identity.sub):
            raise HubError("admin_required", 403)
        self.store.require_member(db, identity)

    def admin_roster(self, identity, limit=25, offset=0):
        """List enrolled accounts in this issuer, even when their optional display names are unavailable."""
        with self.store.transaction() as db:
            self._require_active_admin(db, identity)
            self._check_pagination(limit, offset)
            items, total = self.store.roster_page(db, identity.issuer, limit, offset, self.admin_subjects)
        directory = self.user_directory
        names, names_available = {}, False
        if directory is not None and directory.issuer == identity.issuer:
            try:
                # The hub roster is authoritative. Bound directory enrichment to one request.
                names = {row["sub"]: row["name"] for row in directory.page(100, 0)[0]}
                names_available = True
            except HubError:
                pass
            with self.store.transaction() as db:
                self._require_active_admin(db, identity)
        for item in items:
            item["name"] = names.get(item["sub"])
        return {"items": items, "total": total, "limit": limit, "offset": offset, "names_available": names_available}

    def set_member_status(self, identity, sub, status):
        with self.store.transaction() as db:
            self._require_active_admin(db, identity)
            if not isinstance(sub, str) or not re.fullmatch(r"[^\x00-\x1f\ud800-\udfff]{1,256}", sub):
                raise HubError("invalid_member", 400)
            if status not in ("active", "disabled"):
                raise HubError("invalid_member_status", 400)
            self.limit((identity.issuer, identity.sub, "member-status"), 30)
            if self._admin_check(db, identity.issuer, sub):
                raise HubError("cannot_change_admin", 409)
            account = self.store.lookup_account(db, identity.issuer, sub)
            self.store.change_existing_membership(db, account, status)
        return {"sub": sub, "membership": status}

    def _require_account_administrator(self, identity):
        if not self.is_admin(identity):
            raise HubError("admin_required", 403)
        self.require_member(identity)
        if self.user_provisioning is None:
            raise HubError("account_creation_unavailable", 503)
        self.limit((identity.issuer, identity.sub, "account-administration"), 10)

    def admin_create_member(self, identity, username, password):
        self._require_account_administrator(identity)
        validate_new_account(username, password)
        account = self.user_provisioning.create(username, password)
        member = Identity(self.user_provisioning.issuer, account["sub"], "", 0)
        try:
            administrator = self.is_admin(member)
            if not administrator:
                self.store.activate_member(member)
        except (HubError, OSError, sqlite3.Error):
            # The identity provider has committed. Retry only membership activation.
            return {"account": account, "created": True, "membership": "activation_unconfirmed"}
        if administrator:
            raise HubError("ordinary_member_required", 403)
        return {"account": account, "created": True, "membership": "active"}

    def admin_activate_member(self, identity, sub):
        self._require_account_administrator(identity)
        account = self.user_provisioning.get_user(sub)
        member = Identity(self.user_provisioning.issuer, account["sub"], "", 0)
        if account.get("enabled") is not True or self.is_admin(member):
            raise HubError("ordinary_member_required", 403)
        self.store.activate_member(member)
        return {"account": account, "membership": "active"}

    @staticmethod
    def _hub_members(db, issuer, limit, offset):
        total = db.execute("SELECT COUNT(*) FROM members m JOIN identities i ON i.account_id=m.account_id WHERE i.issuer=?",
                           (issuer,)).fetchone()[0]
        rows = db.execute("SELECT i.sub FROM members m JOIN identities i ON i.account_id=m.account_id "
                          "WHERE i.issuer=? ORDER BY m.rowid,i.sub LIMIT ? OFFSET ?", (issuer, limit, offset)).fetchall()
        return [{"sub": row[0], "name": row[0], "registered_at": None, "enabled": None} for row in rows], total

    def activate(self, identity, invite):
        self.limit((identity.issuer, identity.sub, "activate"), 10)
        if not isinstance(invite, str) or not 16 <= len(invite) <= 128:
            raise HubError("invalid_invitation", 400)
        self.store.activate(identity, invite)
        return {"membership": "active"}

    # ---- Bearer-authenticated mobile surface (identity kind "mobile"; no cookies, no CSRF) ----

    def _effective_state(self, device):
        # A stale heartbeat never reads as online, matching the browser authorization path.
        if device["state"] == "online" and (device["last_heartbeat"] is None
                                            or self.store.clock() - device["last_heartbeat"] > ONLINE_WINDOW):
            return "offline"
        return device["state"]

    def mobile_me(self, identity):
        self.limit((identity.issuer, identity.sub, "mobile-read"), 60)
        return {"account": {"sub": identity.sub, "name": identity.name or identity.sub,
                            "display_name": identity.display_name or None, "email": identity.email or None},
                "membership": self.store.member_status(identity),
                "admin": self.is_admin(identity)}

    def mobile_devices(self, identity):
        self.limit((identity.issuer, identity.sub, "mobile-read"), 60)
        items = [{"device_id": device["device_id"], "name": device["name"], "state": self._effective_state(device),
                  "last_seen": device["last_heartbeat"], "created_at": device["created_at"],
                  "os_name": device["os_name"], "os_version": device["os_version"],
                  "app_version": device["app_version"], "cleanup_failed": bool(device["cleanup_error"])}
                 for device in self.store.devices_of(identity)]
        return {"items": items}

    def mobile_activate(self, identity, invite):
        self.activate(identity, invite)
        return self.mobile_me(identity)

    def mobile_revoke(self, identity, device_id):
        self.limit((identity.issuer, identity.sub, "mobile-revoke"), 10)
        return self.revoke(identity, device_id)

    def mobile_logout(self, identity):
        self.limit((identity.issuer, identity.sub, "mobile-logout"), 10)
        return {"logged_out": True, "sessions_invalidated": self.store.mark_logout(identity)}

    def _installation(self, installation_id, public_key):
        if not isinstance(installation_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", installation_id):
            raise HubError("invalid_installation_id", 400)
        return public_key_fingerprint(public_key)

    def _matching(self, identity, installation_id, public_key, device_id=None, generation=None):
        self.require_member(identity)
        fingerprint = self._installation(installation_id, public_key)
        if ((device_id is not None and (not isinstance(device_id, str) or not re.fullmatch(r"[0-9a-f]{24}", device_id)))
                or (generation is not None and type(generation) is not int)):
            raise HubError("device_not_found", 404)
        device = self.store.own_device(identity, device_id)
        if (device is None or device["installation_id"] != installation_id or device["key_fingerprint"] != fingerprint
                or device["public_key"] != public_key or (generation is not None and device["generation"] != generation)):
            raise HubError("device_not_found", 404)
        return device

    def _challenge(self, identity, installation_id, public_key, name, operation, device=None):
        self.limit((identity.issuer, identity.sub, "enrollment"), 10)
        fingerprint = self._installation(installation_id, public_key)
        challenge_id, expires = secrets.token_urlsafe(24), self.store.clock() + 120
        payload = {"version": 1, "random_nonce": secrets.token_urlsafe(32), "challenge_id": challenge_id,
                   "issuer": identity.issuer, "sub": identity.sub, "installation_id": installation_id,
                   "key_fingerprint": fingerprint, "operation": operation, "expires_at": expires}
        if device:
            payload.update(device_id=device["device_id"], generation=device["generation"],
                           expected_credential_revision=device["credential_revision"])
        raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        self.store.add_challenge(identity, dict(payload, payload=raw, public_key=public_key, name=name))
        return {"challenge_id": challenge_id, "payload": base64.b64encode(raw).decode(), "expires_at": expires}

    def begin_enrollment(self, identity, installation_id, public_key, name):
        self.require_member(identity)
        if self.store.own_device(identity):
            raise HubError("device_already_bound", 409)
        if not isinstance(name, str) or not 1 <= len(name) <= 100 or any(ord(char) < 32 for char in name):
            raise HubError("invalid_device_name", 400)
        return self._challenge(identity, installation_id, public_key, name, "bind")

    def enrollment_status(self, identity, installation_id, public_key):
        device = self._matching(identity, installation_id, public_key)
        return {key: device[key] for key in ("device_id", "generation", "state", "credential_revision")} | {
            "recoverable": device["state"] in RECOVERABLE}

    def begin_recovery(self, identity, installation_id, public_key, device_id, generation, expected_credential_revision):
        device = self._matching(identity, installation_id, public_key, device_id, generation)
        if device["state"] not in RECOVERABLE:
            raise HubError("device_not_recoverable", 409)
        if type(expected_credential_revision) is not int or device["credential_revision"] != expected_credential_revision:
            raise HubError("credential_revision_conflict", 409)
        return self._challenge(identity, installation_id, public_key, device["name"], "recover", device)

    def _ensure(self, device):
        if device["state"] != "pending":
            return
        try:
            self.provisioner.ensure_device(device["device_id"], device["public_key"], device["http_port"], device["ws_port"])
        except Exception:
            raise HubError("provisioning_unavailable", 503) from None
        self.store.mark_provisioned_unless_revoked(device["device_id"])

    def complete_enrollment(self, identity, challenge_id, signature):
        self.limit((identity.issuer, identity.sub, "complete"), 30)
        challenge = self.store.challenge(identity, challenge_id)
        self.store._unconsumed(challenge)
        self.verifier.verify(challenge["payload"], challenge["public_key"], signature)
        if challenge["operation"] == "bind":
            device = self.store.consume_and_reserve_once(identity, challenge_id)
            self._ensure(device)
            token = self.store.issue_initial_credential_unless_revoked(identity, device["device_id"])
        elif challenge["operation"] == "recover":
            device = self._matching(identity, challenge["installation_id"], challenge["public_key"],
                                    challenge["device_id"], challenge["generation"])
            if device["state"] not in RECOVERABLE:
                raise HubError("device_not_recoverable", 409)
            self._ensure(device)
            token = self.store.consume_and_rotate_credential_cas(identity, challenge_id)
        else:
            raise HubError("invalid_enrollment_operation", 400)
        config = self.config(token)
        return {key: config[key] for key in ("device_id", "generation", "credential_revision")} | {
            "control_token": token, "config": config}

    def config(self, token):
        device = self.store.authenticate_control(token)
        with self.store.transaction() as db:
            self.store.require_account_member(db, device["account_id"])
        return {"device_id": device["device_id"], "generation": device["generation"],
                "credential_revision": device["credential_revision"], "public_origin": self.public_origin,
                "ssh": {"host": self.ssh_host, "port": self.ssh_port,
                        "user": "ced_" + device["device_id"], "host_key": self.ssh_host_key},
                "remote_http_port": device["http_port"], "remote_ws_port": device["ws_port"],
                "proxy_token": device["proxy_secret"],
                "automation_claim_selected_version": 2,
                "automation_identity_contexts": self.automation_producers.identity_contexts(
                    device["device_id"], device["generation"])}

    def receive_automation_message(self, token, body):
        return self.automation_producers.receive(self.automation_mailbox, token, body)

    def enqueue_waiting_card(self, token, card):
        if type(card) is dict and {'purpose', 'decision_update', 'decision_status'} & card.keys():
            return decision_cards.enqueue(self.automation_mailbox, self.automation_producers, token, card)
        device = self.store.authenticate_control(token)
        if type(card) is dict and set(card) == {'acceptance_update'}:
            return self._enqueue_acceptance_update(device, card['acceptance_update'])
        flow_id, revision = _card_identity(card)
        if flow_id.startswith(decision_cards.PREFIX):
            raise HubError('invalid_waiting_card', 400)
        matches = self.automation_producers.for_device(device['device_id'], device['generation'])
        if flow_id.startswith(('plan-choice:', 'clarify:', 'plan-release:')) or 'project_id' in card:
            project_id = card.get('project_id')
            matches = [producer for producer in matches if producer['project_id'] == project_id]
            card = {key: value for key, value in card.items() if key != 'project_id'}
        if len(matches) != 1:
            raise HubError('producer_unavailable', 409)
        producer = matches[0]
        if flow_id.startswith('clarify:'):
            flow_id = clarification_route(producer) + flow_id.removeprefix('clarify:')
        encoded = json.dumps(card, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)
        with self.store.transaction() as db:
            existing = db.execute('SELECT id, message_id, lease_id, leased_at, flow_id, abandoned_at, last_failure FROM automation_outbound_cards WHERE device_id=? AND flow_id=? AND requirement_revision=?',
                                  (device['device_id'], flow_id, revision)).fetchone()
            if existing:
                return {'id': existing['id'], 'duplicate': True, 'state': _card_state(existing, self.store.clock())}
            identity = uuid.uuid4().hex
            db.execute('INSERT INTO automation_outbound_cards(id,device_id,producer_id,flow_id,requirement_revision,card_json,created_at) VALUES(?,?,?,?,?,?,?)',
                       (identity, device['device_id'], producer['producer_id'], flow_id,
                        revision, encoded, self.store.clock()))
            return {'id': identity, 'duplicate': False, 'state': 'pending'}

    def _enqueue_acceptance_update(self, device, update):
        if type(update) is not dict or update.get('stage') not in ('approved', 'integrated'):
            raise HubError('invalid_acceptance_update', 400)
        integrated = update['stage'] == 'integrated'
        sha = update.get('commit_sha')
        if (set(update) != ({'inbox_id', 'stage', 'commit_sha'} if integrated else {'inbox_id', 'stage'})
                or not isinstance(update.get('inbox_id'), str) or not re.fullmatch('[a-f0-9]{32}', update['inbox_id'])
                or (integrated and (not isinstance(sha, str) or not re.fullmatch('[a-f0-9]{40}(?:[a-f0-9]{24})?', sha)))):
            raise HubError('invalid_acceptance_update', 400)
        now = self.store.clock()
        with self.store.transaction() as db:
            inbox = db.execute('SELECT payload_json,event_id FROM automation_inbox WHERE id=? AND device_id=? AND generation=?',
                               (update['inbox_id'], device['device_id'], device['generation'])).fetchone()
            payload = json.loads(inbox['payload_json']) if inbox else {}
            decision = payload.get('decision') or {}
            message = payload.get('message_id')
            token = decision.get('decision_id', '')
            if (payload.get('kind') != 'feishu_card_decision' or decision.get('verdict') != 'approved'
                    or not isinstance(token, str) or not token.startswith(('integrate-', 'record-'))
                    or (integrated and not token.startswith('integrate-'))
                    or not isinstance(message, str) or not re.fullmatch('om_[A-Za-z0-9_-]+', message)
                    or inbox['event_id'] == message):
                return {'state': 'unavailable'}
            producers = self.automation_producers.for_device(device['device_id'], device['generation'])
            producers = [row['producer_id'] for row in producers if all(payload.get(key) == row[key]
                         for key in ('channel_account_id', 'app_id', 'chat_id', 'project_id'))]
            if len(producers) != 1:
                return {'state': 'unavailable'}
            producer_id, = producers
            original = db.execute('''SELECT * FROM automation_outbound_cards
                WHERE device_id=? AND producer_id=? AND message_id=? AND flow_id LIKE 'acceptance:%' ''',
                (device['device_id'], producer_id, message)).fetchone()
            if original is None:
                pending = db.execute('''SELECT 1 FROM automation_outbound_cards
                    WHERE device_id=? AND producer_id=? AND message_id IS NULL AND flow_id LIKE 'acceptance:%'
                    AND requirement_revision=? AND EXISTS (SELECT 1 FROM json_each(card_json,'$.body.elements')
                        WHERE json_extract(value,'$.value.decision_id')=?)''',
                    (device['device_id'], producer_id, decision['expected_revision'], token)).fetchone()
                if pending:
                    raise HubError('acceptance_card_receipt_pending', 409)
                return {'state': 'unavailable'}
            previous = json.loads(original['card_json'])
            buttons = [element['value'] for element in previous['body']['elements']
                       if type(element) is dict and element.get('tag') == 'button' and type(element.get('value')) is dict]
            config = previous.get('config')
            if (type(config) is not dict or config.get('update_multi') is not True
                    or now >= original['created_at'] + _CARD_UPDATE_WINDOW
                    or not any({key: value for key, value in button.items() if key != 'flow_id'} == decision
                               for button in buttons)):
                return {'state': 'unavailable'}
            flow = _ACCEPTANCE_EDIT + original['id']
            revision = 2 if integrated else 1
            content = {'update_message_id': message, 'card': _updated_acceptance_card(previous, token, sha),
                       'generation': device['generation'], 'expires_at': original['created_at'] + _CARD_UPDATE_WINDOW}
            encoded = json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
            rows = {row['requirement_revision']: row for row in db.execute('''SELECT * FROM automation_outbound_cards
                    WHERE device_id=? AND producer_id=? AND flow_id=?''', (device['device_id'], producer_id, flow))}
            if integrated and 1 not in rows:
                raise HubError('acceptance_approval_update_pending', 409)
            if revision in rows:
                existing = rows[revision]
                if existing['card_json'] != encoded:
                    raise HubError('acceptance_update_changed', 409)
                return {'id': existing['id'], 'duplicate': True, 'state': _card_state(existing, now)}
            identity = uuid.uuid4().hex
            db.execute('INSERT INTO automation_outbound_cards(id,device_id,producer_id,flow_id,requirement_revision,card_json,created_at) VALUES(?,?,?,?,?,?,?)',
                       (identity, device['device_id'], producer_id, flow, revision, encoded, now))
            return {'id': identity, 'duplicate': False, 'state': 'pending'}

    def lookup_outbound_card(self, token, body):
        if type(body) is dict and 'protocol' in body:
            result = decision_cards.lookup(self.automation_mailbox, self.automation_producers, token, body)
            if result is not None:
                return result
            body = {'producer_id': body['producer_id'], 'message_id': body['message_id']}
        if (type(body) is not dict or set(body) != {'producer_id', 'message_id'}
                or any(not isinstance(body.get(key), str) or not body[key] or len(body[key]) > 256
                       for key in ('producer_id', 'message_id'))):
            raise HubError('invalid_request_fields', 400)
        config = self.automation_producers.authenticate(body['producer_id'], token)
        with self.store.transaction() as db:
            row = db.execute("SELECT card_json FROM automation_outbound_cards WHERE producer_id=? AND device_id=? "
                             "AND message_id=? AND flow_id NOT LIKE 'acceptance-edit:%' AND flow_id NOT GLOB 'ce2:*' "
                             "AND (flow_id NOT GLOB 'clarify:*' OR flow_id GLOB ?)",
                             (config['producer_id'], config['device_id'], body['message_id'],
                              clarification_route(config) + '*')).fetchone()
            if row is None:
                return {'card': None}
            return {'card': json.loads(row['card_json'])}

    def claim_outbound_card(self, token, body):
        if type(body) is dict and 'protocol' in body:
            claim = decision_cards.claim(self.automation_mailbox, self.automation_producers, token, body)
            if claim is not None:
                return claim
            body = {'producer_id': body['producer_id']}
        if type(body) is not dict or set(body) != {'producer_id'} or not isinstance(body.get('producer_id'), str):
            raise HubError('invalid_request_fields', 400)
        config = self.automation_producers.authenticate(body['producer_id'], token)
        with self.store.transaction() as db:
            now = self.store.clock()
            while True:
                row = db.execute('''SELECT q.id,q.flow_id,q.card_json,q.send_attempts,q.first_attempt_at FROM automation_outbound_cards AS q
                    WHERE q.producer_id=? AND q.message_id IS NULL AND q.abandoned_at IS NULL
                    AND q.flow_id NOT GLOB 'ce2:*'
                    AND (q.flow_id NOT GLOB 'clarify:*' OR q.flow_id GLOB ?)
                    AND (q.lease_id IS NULL OR (q.flow_id LIKE 'acceptance-edit:%' AND q.leased_at<=?)
                         OR (q.flow_id NOT LIKE 'acceptance-edit:%' AND q.leased_at<=?))
                    AND (q.flow_id NOT LIKE 'acceptance-edit:%' OR (q.device_id=?
                        AND json_extract(q.card_json,'$.generation')=? AND json_extract(q.card_json,'$.expires_at')>?
                        AND EXISTS (SELECT 1 FROM devices d WHERE d.device_id=q.device_id AND d.generation=?
                            AND d.state IN ('provisioned','online','offline')) AND NOT EXISTS (
                        SELECT 1 FROM automation_outbound_cards AS prior WHERE prior.device_id=q.device_id
                        AND prior.flow_id=q.flow_id AND prior.requirement_revision<q.requirement_revision AND prior.message_id IS NULL)))
                    ORDER BY q.created_at,q.id LIMIT 1''',
                    (config['producer_id'], clarification_route(config) + '*', now - _EDIT_LEASE_SECONDS,
                     now - _CARD_LEASE_SECONDS, config['device_id'], config['generation'], now,
                     config['generation'])).fetchone()
                if row is None:
                    return {'card': None}
                attempts = int(row['send_attempts'] or 0)
                first_attempt = row['first_attempt_at']
                if not row['flow_id'].startswith(_ACCEPTANCE_EDIT):
                    if first_attempt is None:
                        first_attempt = now
                    # A full lease must fit inside Feishu's one-hour message UUID window.
                    elif now + _CARD_LEASE_SECONDS >= first_attempt + _CREATE_DEDUP_SECONDS:
                        db.execute('UPDATE automation_outbound_cards SET abandoned_at=?,last_failure=? WHERE id=?',
                                   (now, 'send_outcome_unknown', row['id']))
                        logging.getLogger(__name__).error(
                            'automation_waiting_card_send_outcome_unknown id=%s attempts=%s', row['id'], attempts)
                        continue
                    attempts += 1
                    if attempts > _CARD_SEND_ATTEMPTS:
                        db.execute('UPDATE automation_outbound_cards SET abandoned_at=?,last_failure=? WHERE id=? AND abandoned_at IS NULL',
                                   (now, 'send_attempts_exhausted', row['id']))
                        logging.getLogger(__name__).error(
                            'automation_waiting_card_abandoned id=%s flow=%s attempts=%s',
                            row['id'], row['flow_id'], attempts - 1)
                        continue
                lease_id = secrets.token_urlsafe(32)
                db.execute('UPDATE automation_outbound_cards SET lease_id=?,leased_at=?,send_attempts=?,first_attempt_at=? WHERE id=?',
                           (lease_id, now, attempts, first_attempt, row['id']))
                content = json.loads(row['card_json'])
                claim = {'id': row['id'], 'lease_id': lease_id}
                if row['flow_id'].startswith(_ACCEPTANCE_EDIT):
                    return {**claim, 'card': content['card'], 'update_message_id': content['update_message_id']}
                return {**claim, 'card': content}

    def mark_outbound_card(self, token, body):
        if (type(body) is not dict or set(body) != {'producer_id', 'id', 'message_id', 'lease_id'}
                or any(not isinstance(body.get(key), str) or not body[key] or len(body[key]) > 256
                       for key in ('producer_id', 'id', 'message_id', 'lease_id'))):
            raise HubError('invalid_request_fields', 400)
        config = self.automation_producers.authenticate(body['producer_id'], token)
        with self.store.transaction() as db:
            row = db.execute('SELECT * FROM automation_outbound_cards WHERE id=? AND producer_id=?',
                             (body['id'], config['producer_id'])).fetchone()
            if row is None or row['lease_id'] != body['lease_id']:
                raise HubError('outbound_card_changed', 409)
            if row['flow_id'].startswith(decision_cards.PREFIX):
                return decision_cards.mark(db, self.store, config, row, body['message_id'])
            if row['flow_id'].startswith('clarify:') and not row['flow_id'].startswith(clarification_route(config)):
                raise HubError('outbound_card_changed', 409)
            if row['flow_id'].startswith(_ACCEPTANCE_EDIT):
                content = json.loads(row['card_json'])
                if content['update_message_id'] != body['message_id'] or content['generation'] != config['generation']:
                    raise HubError('outbound_card_changed', 409)
            if row['message_id'] == body['message_id']:
                return {'id': body['id'], 'state': 'sent'}
            if row['message_id'] is not None:
                raise HubError('outbound_card_changed', 409)
            changed = db.execute('''UPDATE automation_outbound_cards SET message_id=?,abandoned_at=NULL,last_failure=NULL
                WHERE id=? AND producer_id=? AND lease_id=? AND message_id IS NULL''',
                (body['message_id'], body['id'], config['producer_id'], body['lease_id']))
            if changed.rowcount != 1:
                raise HubError('outbound_card_changed', 409)
        return {'id': body['id'], 'state': 'sent'}

    def claim_automation_message(self, token, limit=1):
        claimed = self.automation_mailbox.claim(token, limit)
        if limit == 1:
            return {'message': claimed}
        messages = claimed or []
        return {'message': messages[0] if messages else None, 'messages': messages}

    def claim_selected_automation_message(self, token, selection):
        return {'message': self.automation_mailbox.claim_selected(token, **selection)}

    def acknowledge_automation_message(self, token, message_id, lease_id):
        return self.automation_mailbox.acknowledge(token, message_id, lease_id)

    def reject_automation_message(self, token, message_id, lease_id, reason):
        return self.automation_mailbox.reject(token, message_id, lease_id, reason)

    @staticmethod
    def _device_info(**values):
        info = {}
        for key, value in values.items():
            if value is None:
                continue
            if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,63}", value):
                raise HubError("invalid_device_info", 400)
            info[key] = value
        return info

    def heartbeat(self, token, installation_id, runtime_ready, os_name=None, os_version=None, app_version=None):
        device = self.store.authenticate_control(token)
        self.config(token)
        if installation_id != device["installation_id"] or type(runtime_ready) is not bool:
            raise HubError("installation_mismatch", 403)
        info = self._device_info(os_name=os_name, os_version=os_version, app_version=app_version)
        # A caller's readiness claim alone is never evidence of two live channels.
        online = False
        if runtime_ready and self.channel_probe:
            try:
                online = self.channel_probe(device) is True
            except Exception:
                online = False
        self.store.update_online(device, token, online, info)
        return {"state": "online" if online else "offline"}

    def revoke(self, identity, device_id):
        device = self.store.device(device_id)
        if device["account_id"] != self.store.account_id(identity) and not self.is_admin(identity):
            raise HubError("device_not_found", 404)
        return self._revoke(device)

    def revoke_control(self, token):
        return self._revoke(self.store.authenticate_control(token))

    def _revoke(self, device):
        self.store.mark_revoking(device["device_id"])
        try:
            self.provisioner.disable_device(device["device_id"])
            self.provisioner.terminate_verified_connections(device["device_id"])
            inspected = self.provisioner.inspect_device(device["device_id"])
            if inspected.get("connections") != 0 or inspected.get("listeners") != 0:
                raise RuntimeError("cleanup_incomplete")
        except Exception:
            self.store.finish_revoke(device["device_id"], "cleanup_failed")
        else:
            self.store.finish_revoke(device["device_id"])
        result = self.store.device(device["device_id"])
        return {"device_id": result["device_id"], "state": result["state"], "cleanup_error": result["cleanup_error"]}

    def reconcile(self):
        return [self._revoke(device) for device in self.store.revoking_devices()]

    def authorize(self, identity, cookie, *, method, uri, context=None, origin=None):
        self.require_member(identity)
        self.sessions.validate(identity, cookie)
        if method not in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"):
            raise HubError("method_rejected", 403)
        if origin is not None and origin != self.public_origin:
            raise HubError("origin_rejected", 403)
        if method not in ("GET", "HEAD") and origin != self.public_origin:
            raise HubError("origin_rejected", 403)
        parsed = urlsplit(uri)
        if parsed.scheme or parsed.netloc or not parsed.path.startswith("/") or "\\" in uri:
            raise HubError("invalid_request_uri", 400)
        device = self.store.own_device(identity)
        if (not device or device["state"] != "online" or device["last_heartbeat"] is None
                or self.store.clock() - device["last_heartbeat"] > 45):
            raise HubError("device_offline", 503)
        websocket = parsed.path == "/workbench-runtime"
        query = parse_qs(parsed.query, keep_blank_values=True)
        if websocket:
            if (method != "GET" or set(query) != {"orca-client", "ce_context"}
                    or query["orca-client"] != ["web"] or len(query["ce_context"]) != 1
                    or origin != self.public_origin):
                raise HubError("websocket_rejected", 403)
            context = query["ce_context"][0]
        document = parsed.path in self.document_paths and method in ("GET", "HEAD") and context is None
        static = parsed.path in self.static_paths and method in ("GET", "HEAD")
        if not context and not document and not static:
            raise HubError("context_required", 403)
        metadata = {}
        if not static:
            context_id, scope = self.sessions.context(identity, cookie, device, context)
            metadata = {"X-CE-Page-Context": context_id, "X-CE-Storage-Scope": scope}
        # Recheck revocation after context creation and before publishing a route.
        current = self.store.device(device["device_id"])
        if current["state"] != "online" or current["generation"] != device["generation"]:
            raise HubError("device_offline", 503)
        return {"X-CE-Upstream": f"127.0.0.1:{device['ws_port'] if websocket else device['http_port']}",
                "X-CE-Device-Proof": device["proxy_secret"], **metadata}
