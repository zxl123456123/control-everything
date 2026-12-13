"""Local-only connector controls; product gateway explicitly mounts these handlers."""

import secrets
import re
from contextlib import nullcontext
from urllib.parse import parse_qs, urlsplit

from control_everything.integrations.remote_access import PROXY_HEADER
from control_everything.integrations.remote_connector import ConnectorError

PATHS = {"/api/desktop/remote/status", "/api/desktop/remote/authorize",
         "/api/desktop/remote/confirm", "/api/desktop/remote/revoke"}
ACCOUNT_PATHS = {"/api/desktop/account/" + name for name in
                 ("status", "authorize", "logout", "members", "invitations", "activate", "configure",
                  "create-member", "activate-member")}


def handle_account(handler, path, *, write=False):
    if path not in ACCOUNT_PATHS:
        return False
    desktop = getattr(handler.server, 'desktop', None)
    lock = getattr(desktop, 'configuration_lock', None) if write else None
    with lock if lock is not None else nullcontext():
        return _handle_account(handler, path, write=write)


def _handle_account(handler, path, *, write=False):
    if path not in ACCOUNT_PATHS:
        return False
    if (not local_control_allowed(handler, write=write)
            or handler.headers.get_all("X-Session-Client", []) != ["panel"]):
        handler.reject(403, "local_control_required")
        return True
    account = getattr(handler.server, "desktop_account", None)
    name, query = path.rsplit("/", 1)[-1], urlsplit(handler.path).query
    try:
        status = 200
        desktop = getattr(handler.server, 'desktop', None)
        if write and getattr(desktop, 'configuration_changed', False):
            raise ConnectorError('remote_restart_required', 409)
        if (query and (write or name != "members")) or (
                name in ("create-member", "activate-member") and "?" in handler.path):
            raise ValueError("invalid_request")
        maximum = 16384 if name in ("create-member", "activate-member") else 1024
        body = handler.read_json_body(max_bytes=maximum, strict=True) if write else {}
        expected = {"invite"} if name == "activate" else {"issuer", "hub_origin"} if name == "configure" else set()
        if write and name == "create-member":
            expected = {"username", "password"}
        elif write and name == "activate-member":
            expected = {"sub"}
        if not isinstance(body, dict) or set(body) != expected:
            raise ValueError("invalid_request")
        if name == "configure" and write:
            setup = getattr(getattr(handler.server, "desktop", None), "server_setup", None)
            connector = getattr(handler.server, "remote_connector", None)
            if (setup is None or (account is not None and account.status().get('state') != 'signed_out')
                    or (connector is not None and connector.status().get('state') != 'unbound')):
                raise ConnectorError("remote_configuration_locked", 409)
            setup.configure(body['issuer'], body['hub_origin'])
            desktop.configuration_changed = True
            if getattr(handler.server, 'decision_windows', None):
                handler.server.decision_windows.reset()
            value = {"saved": True, "restart_required": True}
        elif account is None:
            if name != "status" or write:
                raise ConnectorError("remote_not_configured", 409)
            value = {"configured": False, "state": "signed_out", "account": None, "admin": False}
        elif not write and name == "status":
            value = account.status()
            value['service_configurable'] = getattr(getattr(handler.server, 'desktop', None), 'server_setup', None) is not None
        elif not write and name == "members":
            values = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=2)
            if (set(values) - {"limit", "offset"} or any(len(parts) != 1 or
                    not re.fullmatch(r"[0-9]{1,10}", parts[0]) for parts in values.values())):
                raise ValueError("invalid_pagination")
            limit, offset = int(values.get("limit", ["25"])[0]), int(values.get("offset", ["0"])[0])
            if not 1 <= limit <= 100 or not 0 <= offset <= 2147483647:
                raise ValueError("invalid_pagination")
            value = account.members(limit, offset)
        elif write and name in ("authorize", "logout"):
            if getattr(handler.server, 'decision_windows', None):
                handler.server.decision_windows.reset()
            value = getattr(account, name)()
        elif write and name in ("invitations", "activate"):
            value = account.mutate(name, body)
        elif write and name in ("create-member", "activate-member"):
            value = account.admin_mutate(name, body)
            if name == "create-member":
                status = 201 if value["membership"] == "active" else 202
        else:
            handler.reject(405, "method_not_allowed")
            return True
        handler.reply(status, value)
    except ConnectorError as error:
        handler.reject(error.status or 503, error.code)
    except (ValueError, TypeError, UnicodeError) as error:
        if name in ("create-member", "activate-member") and str(error) == "body_too_large":
            handler.reject(413, "body_too_large")
        else:
            handler.reject(400, "invalid_request")
    return True


def local_control_allowed(handler, *, write=False):
    origin = handler.server.local_origin
    authority = urlsplit(origin).netloc
    if (handler.client_address[0] != "127.0.0.1"
            or handler.headers.get_all("Host", []) != [authority]
            or handler.headers.get_all(PROXY_HEADER, [])
            or handler.headers.get_all("X-CE-Proxy-Token", [])):
        return False
    origins = handler.headers.get_all("Origin", [])
    if origins and origins != [origin]:
        return False
    if write:
        tokens = handler.headers.get_all("X-Session-CSRF", [])
        return (origins == [origin] and len(tokens) == 1
                and secrets.compare_digest(tokens[0], handler.server.csrf_token))
    return True


def handle_get(handler, path):
    if handle_account(handler, path):
        return True
    if path not in PATHS:
        return False
    if path != "/api/desktop/remote/status":
        handler.reject(405, "method_not_allowed")
    elif not local_control_allowed(handler):
        handler.reject(403, "local_control_required")
    else:
        connector = getattr(handler.server, "remote_connector", None)
        handler.reply(200, connector.status() if connector else {
            "state": "unbound", "code": "remote_not_configured", "configured": False})
    return True


def handle_post(handler, path):
    if path not in PATHS and path not in ACCOUNT_PATHS:
        return False
    desktop = getattr(handler.server, 'desktop', None)
    lock = getattr(desktop, 'configuration_lock', None)
    with lock if lock is not None else nullcontext():
        return _handle_post(handler, path)


def _handle_post(handler, path):
    if handle_account(handler, path, write=True):
        return True
    if path not in PATHS:
        return False
    if not local_control_allowed(handler, write=True):
        handler.reject(403, "local_control_required")
        return True
    if getattr(getattr(handler.server, 'desktop', None), 'configuration_changed', False):
        handler.reject(409, 'remote_restart_required')
        return True
    connector = getattr(handler.server, "remote_connector", None)
    if connector is None:
        handler.reject(409, "remote_not_configured")
        return True
    actions = {"/api/desktop/remote/authorize": connector.begin_authorization,
               "/api/desktop/remote/confirm": connector.confirm,
               "/api/desktop/remote/revoke": connector.revoke}
    if path not in actions:
        handler.reject(405, "method_not_allowed")
        return True
    try:
        if path == "/api/desktop/remote/authorize" and getattr(handler.server, "desktop_account", None):
            account = handler.server.desktop_account
            account_status = account.status()
            if account_status.get("state") == "signed_in":
                connector.begin_account_authorization(account)
            elif account_status.get("state") != "signed_out" or account_status.get("code"):
                raise ConnectorError(account_status.get("code") or "remote_authorization_in_progress")
            else:
                connector.begin_authorization()
        else:
            actions[path]()
        handler.reply(200, connector.status())
    except ConnectorError as error:
        handler.reject(409, error.code)
    return True

def handle_health(handler, raw_path, method="GET"):
    """Integration mounts this before ordinary routing, never on the public edge."""
    if raw_path.split("?", 1)[0] != "/__ce_remote_health":
        return False
    connector = getattr(handler.server, "remote_connector", None)
    access = connector.remote_access if connector else None
    if method != "GET":
        handler.reject(405, "method_not_allowed")
    elif (not access or not access.accept_proxy_request(handler.headers)
            or handler.headers.get_all("Origin", []) != [access.public_origin]):
        handler.reject(403, "remote_probe_rejected")
    elif not (match := re.fullmatch(r"/__ce_remote_health\?nonce=([A-Za-z0-9_-]{32})", raw_path)):
        handler.reject(400, "remote_probe_invalid")
    else:
        identity = connector.health_identity
        runtime = getattr(handler.server, "workbench_runtime", None)
        if not identity or not runtime or not runtime.ready:
            handler.reject(503, "remote_runtime_unavailable")
        else:
            handler.reply(200, {"nonce": match[1], "device_id": identity["device_id"], "generation": identity["generation"],
                                "platform_installation_id": identity["platform_installation_id"], "channel": "http", "ready": True})
    return True
