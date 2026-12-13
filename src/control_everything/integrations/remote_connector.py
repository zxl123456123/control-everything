"""Self-hosted device authorization and installation-owned remote connection lifecycle."""

import base64
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
import uuid

from control_everything.integrations.oidc_discovery import DiscoveryError, OidcDiscovery
from control_everything.integrations.remote_access import RemoteAccess, public_origin
from control_everything.integrations.remote_tunnel import RemoteTunnel, TunnelConfig
from control_everything.integrations.workbench_runtime import safe_path
from control_everything.platform.windows_jobs import WindowsAPI, ProcessError

NAMESPACE = "control-everything-device-enrollment-v1"
LIMIT = 65536


def verified_complete_uri(value, issuer):
    if (not isinstance(value, str) or not 1 <= len(value) <= 4096
            or any(ord(char) <= 32 or ord(char) == 127 for char in value)
            or '\\' in value or '#' in value):
        return None
    try:
        uri, source = urlsplit(value), urlsplit(issuer)
        uri.port  # Validate malformed ports before exposing the URI.
        if (uri.scheme != 'https' or (uri.scheme, uri.netloc) != (source.scheme, source.netloc)
                or uri.username or uri.password or uri.fragment):
            return None
    except ValueError:
        return None
    return value


class ConnectorError(Exception):
    def __init__(self, code, status=0):
        self.code, self.status = code, status
        super().__init__(code)


@dataclass(frozen=True)
class ConnectorConfig:
    issuer: str
    hub_origin: str
    ssh_executable: Path
    keygen_executable: Path
    client_id: str = "workbench-desktop"

    def __post_init__(self):
        public_origin(self.hub_origin)
        parsed = urlsplit(self.issuer)
        public_origin("https://" + parsed.netloc)
        # Any HTTPS issuer path is accepted; endpoints come from OIDC discovery, not provider-specific paths.
        if (parsed.scheme != "https" or parsed.query or parsed.fragment or
                not re.fullmatch(r"(?:/[A-Za-z0-9_.~-]+)*", parsed.path) or
                any(part in (".", "..") for part in parsed.path.split("/"))):
            raise ValueError("remote_issuer_invalid")
        if self.client_id != "workbench-desktop":
            raise ValueError("remote_client_invalid")
        for path in (self.ssh_executable, self.keygen_executable):
            if not safe_path(path).is_file():
                raise ValueError("remote_tool_missing")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ConnectorError("remote_redirect_rejected")


class RemotePeer:
    """Fixed HTTPS endpoints; never follow identity or hub redirects."""
    def __init__(self, config):
        self.config = config
        self.opener = build_opener(NoRedirect())
        self.discovery = OidcDiscovery(config.issuer)

    def request(self, method, path, body=None, token=None, *, oauth=False):
        if oauth:
            name = {"/auth/device": "device_authorization_endpoint", "/token": "token_endpoint"}.get(path)
            if name is None:
                raise ConnectorError("remote_endpoint_invalid")
            try:
                url = self.discovery.endpoint(name)
            except DiscoveryError:
                raise ConnectorError("remote_network_unavailable") from None  # retried like any unreachable identity service
        else:
            parsed = urlsplit(path)
            if (not path.startswith("/remote/desktop/") or parsed.fragment
                    or parsed.query and parsed.path != "/remote/desktop/admin/members"):
                raise ConnectorError("remote_endpoint_invalid")
            url = self.config.hub_origin + path
        headers = {"Accept": "application/json"}
        data = None
        if body is not None:
            data = (urlencode(body) if oauth else json.dumps(body, allow_nan=False)).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded" if oauth else "application/json"
        if token:
            headers["Authorization"] = "Bearer " + token
        request = Request(url, data=data, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=15) as response:
                raw = response.read(LIMIT + 1)
        except HTTPError as error:
            raw = error.read(LIMIT + 1)
            try:
                code = json.loads(raw).get("error", "remote_request_rejected")
            except (ValueError, AttributeError):
                code = "remote_request_rejected"
            if not isinstance(code, str) or not re.fullmatch(r"[a-z_]{1,80}", code):
                code = "remote_request_rejected"
            raise ConnectorError(code, error.code) from None
        except (URLError, TimeoutError, OSError):
            raise ConnectorError("remote_network_unavailable") from None
        if len(raw) > LIMIT:
            raise ConnectorError("remote_response_invalid")
        try:
            value = json.loads(raw)
        except ValueError:
            raise ConnectorError("remote_response_invalid") from None
        if not isinstance(value, dict):
            raise ConnectorError("remote_response_invalid")
        return value


class DPAPI:
    """CurrentUser only, with UI forbidden; no machine-wide or plaintext fallback."""
    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]

    def _call(self, raw, decrypt):
        if os.name != "nt":
            raise ConnectorError("remote_windows_required")
        source_buffer = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
        source, result = self.Blob(len(raw), source_buffer), self.Blob()
        crypt = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.LocalFree.argtypes = [ctypes.c_void_p]
        kernel.LocalFree.restype = ctypes.c_void_p
        operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
        operation.argtypes = [ctypes.POINTER(self.Blob), ctypes.c_void_p, ctypes.c_void_p,
                              ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(self.Blob)]
        operation.restype = wintypes.BOOL
        if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
            raise ConnectorError("remote_credential_protection_failed")
        try:
            return ctypes.string_at(result.data, result.size)
        finally:
            kernel.LocalFree(result.data)

    def protect(self, raw):
        return self._call(raw, False)

    def unprotect(self, raw):
        return self._call(raw, True)


def restrict_private(path):
    """Remove inherited grants before writing private material."""
    if os.name != "nt":
        raise ConnectorError("remote_windows_required")
    system = Path(os.environ["SystemRoot"]) / "System32"
    result = subprocess.run([str(system / "whoami.exe"), "/user", "/fo", "csv", "/nh"],
                            capture_output=True, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    sid = re.search(rb"S-1-5-[0-9-]+", result.stdout)
    if not sid:
        raise ConnectorError("remote_user_identity_missing")
    descriptor = ctypes.c_void_p()
    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL
    advapi.SetFileSecurityW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p]
    advapi.SetFileSecurityW.restype = wintypes.BOOL
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    sddl = "D:P(A;OICI;FA;;;" + sid.group().decode() + ")(A;OICI;FA;;;SY)"
    if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(descriptor), None):
        raise ConnectorError("remote_private_acl_failed")
    try:
        if not advapi.SetFileSecurityW(str(path), 0x80000004, descriptor):
            raise ConnectorError("remote_private_acl_failed")
    finally:
        kernel.LocalFree(descriptor)


class ConnectorStore:
    def __init__(self, root, *, protector=None, secure_directory=restrict_private, api=None):
        self.root = safe_path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        secure_directory(self.root)
        self.protector = protector or DPAPI()
        self.api = api
        self._thread_lock = threading.Lock()

    @contextmanager
    def locked(self):
        with self._thread_lock:
            api = self.api or WindowsAPI()
            owner = api.owner(self.root / "connector.lock")
            if not owner:
                raise ConnectorError("remote_installation_in_use")
            try:
                yield
            finally:
                api.close(owner)

    def read(self, name, *, protected=False):
        path = safe_path(self.root / name)
        if not path.exists():
            return None
        if path.stat().st_size > LIMIT:
            raise ConnectorError("remote_state_invalid")
        raw = path.read_bytes()
        try:
            value = json.loads(self.protector.unprotect(raw) if protected else raw)
        except (ValueError, OSError):
            raise ConnectorError("remote_state_invalid") from None
        if not isinstance(value, dict):
            raise ConnectorError("remote_state_invalid")
        return value

    def write(self, name, value, *, protected=False):
        raw = json.dumps(value, allow_nan=False).encode()
        if protected:
            raw = self.protector.protect(raw)
        path = safe_path(self.root / name)
        temporary = safe_path(self.root / (".pending-" + uuid.uuid4().hex))
        try:
            with temporary.open("xb") as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    def clear(self, name):
        safe_path(self.root / name).unlink(missing_ok=True)


class InitialServerConfig:
    """Write one server identity only before any remote credentials exist."""
    def __init__(self, root, ssh, keygen, *, store_factory=ConnectorStore):
        self.root, self.ssh, self.keygen, self.store_factory = safe_path(root), ssh, keygen, store_factory
        self.expected_storage = None

    def load(self, embedded=None):
        if not embedded and not safe_path(self.root / 'server-config.bin').exists():
            return None
        store = self.store_factory(self.root)
        with store.locked():
            value = store.read('server-config.bin', protected=True)
            if value is not None:
                if (not isinstance(value, dict) or set(value) != {'issuer', 'hub_origin', 'storage'}
                        or not isinstance(value['storage'], str) or
                        not re.fullmatch(r'legacy|isolated|generation-[0-9a-f]{32}', value['storage'])):
                    raise ConnectorError('remote_state_invalid')
                ConnectorConfig(value['issuer'], value['hub_origin'], self.ssh, self.keygen)
                if embedded and (value['storage'] != 'legacy' or
                                 {key: value[key] for key in embedded} != embedded):
                    raise ConnectorError('remote_configuration_locked', 409)
            elif embedded:
                ConnectorConfig(embedded['issuer'], embedded['hub_origin'], self.ssh, self.keygen)
                value = {**embedded, 'storage': 'legacy'}
                store.write('server-config.bin', value, protected=True)
            else:
                raise ConnectorError('remote_state_invalid')
        self.expected_storage = value['storage']
        return value

    def configure(self, issuer, hub_origin):
        ConnectorConfig(issuer, hub_origin, self.ssh, self.keygen)
        store = self.store_factory(self.root)
        with store.locked():
            current = store.read('server-config.bin', protected=True)
            if (current.get('storage') if current else None) != self.expected_storage:
                raise ConnectorError('remote_configuration_locked', 409)
            if current is None:
                if any(item.name != 'connector.lock' for item in store.root.iterdir()):
                    raise ConnectorError('remote_configuration_locked', 409)
            else:
                storage = current.get('storage')
                if not isinstance(storage, str) or not re.fullmatch(r'isolated|generation-[0-9a-f]{32}', storage):
                    raise ConnectorError('remote_configuration_locked', 409)
                previous = store.root / ('self-hosted' if storage == 'isolated' else storage)
                if previous.exists():
                    previous_store = self.store_factory(previous)
                    with previous_store.locked():
                        if any((previous / name).exists() for name in ('credentials.bin', 'account-oauth.json', 'pending.json', 'revocation.json', 'revocation_requested.json')):
                            raise ConnectorError('remote_configuration_locked', 409)
            store.write('server-config.bin', {'issuer': issuer, 'hub_origin': hub_origin,
                        'storage': 'generation-' + uuid.uuid4().hex}, protected=True)


class DeviceKeys:
    def __init__(self, executable):
        self.executable = safe_path(executable)

    def ensure(self, store):
        key = safe_path(store.root / "device_ed25519")
        identity = store.read("installation.json")
        if identity:
            if not key.is_file():
                raise ConnectorError("remote_private_key_missing")
        else:
            if key.exists():
                raise ConnectorError("remote_identity_incomplete")
            self._run(["-q", "-t", "ed25519", "-N", "", "-C", "control-everything-device", "-f", str(key)])
            identity = {"installation_id": str(uuid.uuid4())}
            store.write("installation.json", identity)
        public = " ".join(self._run(["-y", "-f", str(key)]).decode().split()[:2])
        if not re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/]{68}", public):
            raise ConnectorError("remote_public_key_invalid")
        fingerprint = "SHA256:" + base64.b64encode(hashlib.sha256(base64.b64decode(public.split()[1])).digest()).decode().rstrip("=")
        return {**identity, "public_key": public, "key_fingerprint": fingerprint}

    def sign(self, store, payload):
        return self._run(["-Y", "sign", "-f", str(store.root / "device_ed25519"), "-n", NAMESPACE], payload).decode()

    def _run(self, argv, data=None):
        try:
            result = subprocess.run([str(self.executable), *argv], input=data, capture_output=True,
                                    timeout=20, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            return result.stdout
        except (OSError, subprocess.SubprocessError):
            raise ConnectorError("remote_key_operation_failed") from None


_IDENTITY_CONTEXT_KEYS = ('producer_id', 'project_id', 'channel_account_id', 'app_id', 'chat_id', 'device_id', 'generation')
_IDENTITY_SEND_STATES = {'queued', 'sending', 'unknown', 'sent', 'expired'}


def _identity_text(value):
    return type(value) is str and value and len(value) <= 256 and all(ord(char) >= 32 for char in value)


def _identity_context_fields(value, code='remote_identity_context_invalid'):
    if (type(value) is not dict or set(value) != set(_IDENTITY_CONTEXT_KEYS)
            or type(value['generation']) is not int or value['generation'] < 1
            or any(not _identity_text(value[key]) for key in _IDENTITY_CONTEXT_KEYS if key != 'generation')):
        raise ConnectorError(code)
    return {key: value[key] for key in _IDENTITY_CONTEXT_KEYS}


def _frozen_identity_context(context):
    if (type(context) is not dict or set(context) != {*_IDENTITY_CONTEXT_KEYS, 'hub_origin'}
            or type(context['hub_origin']) is not str or not context['hub_origin']
            or any(ord(char) < 32 for char in context['hub_origin'])):
        raise ConnectorError('remote_identity_context_invalid')
    return context['hub_origin'], _identity_context_fields({key: context[key] for key in _IDENTITY_CONTEXT_KEYS})


def _identity_challenge(challenge):
    if (type(challenge) is not dict or set(challenge) != {'challenge_id', 'nonce', 'expires_at'}
            or type(challenge['challenge_id']) is not str or not re.fullmatch(r'[0-9a-f]{32}', challenge['challenge_id'])
            or not _identity_text(challenge['nonce']) or not _identity_text(challenge['expires_at'])):
        raise ConnectorError('remote_identity_send_invalid', 400)
    return challenge


def _parse_identity_send_status(value, challenge_id, expected=None):
    fields = {'attempt_id', 'challenge_id', 'state', 'expires_at', 'context', 'message_id'}
    if (type(value) is not dict or set(value) != fields
            or type(value['attempt_id']) is not str or not re.fullmatch(r'[0-9a-f]{32}', value['attempt_id'])
            or value['challenge_id'] != challenge_id or value['state'] not in _IDENTITY_SEND_STATES
            or not _identity_text(value['expires_at'])):
        raise ConnectorError('remote_response_invalid')
    context = _identity_context_fields(value['context'], 'remote_response_invalid')
    if expected is not None and any(type(context[key]) is not type(expected[key]) or context[key] != expected[key]
                                    for key in expected):
        raise ConnectorError('remote_response_invalid')
    message_id = value['message_id']
    if value['state'] == 'sent':
        if not _identity_text(message_id):
            raise ConnectorError('remote_response_invalid')
    elif message_id is not None:
        raise ConnectorError('remote_response_invalid')
    return {'attempt_id': value['attempt_id'], 'challenge_id': value['challenge_id'], 'state': value['state'],
            'expires_at': value['expires_at'], 'context': context, 'message_id': message_id}


def _mailbox_messages(response):
    if not isinstance(response, dict):
        raise ValueError('remote_mailbox_response_invalid')
    if set(response) == {'message'}:
        return [] if response['message'] is None else [response['message']]
    if (set(response) == {'message', 'messages'} and isinstance(response.get('messages'), list)
            and ((response['message'] is None and not response['messages'])
                 or (response['messages'] and response['messages'][0] == response['message']))):
        return list(response['messages'])
    raise ValueError('remote_mailbox_response_invalid')


class RemoteConnector:
    def __init__(self, config, store, *, peer=None, keys=None, tunnel_factory=RemoteTunnel,
                 now=time.monotonic, on_revoked=None, mailbox_sink=None):
        self.config, self.store = config, store
        self.peer = peer or RemotePeer(config)
        self.keys = keys or DeviceKeys(config.keygen_executable)
        self.tunnel_factory, self.now = tunnel_factory, now
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._worker = None
        self._oauth = None
        self._oauth_refresh = self._oauth_deadline = None
        self._grant = None
        self._identity = None
        self._account = None
        self._session_account = self._session_expected = None
        self._status_match = None
        self._tunnel = None
        self._access = None
        self._state = "unbound"
        self._code = "unbound"
        self._credentials = None
        self._next_retry, self._failures = 0, 0
        self._operation = None
        self._on_revoked = on_revoked
        self._health_identity = None
        self.mailbox_sink = mailbox_sink
        self.mailbox_code = None
        self._decision_context = None
        self._decision_epoch = 0

    def status(self):
        with self._lock:
            result = {"state": self._state, "code": self._code, "configured": True,
                      "portal_url": self.config.hub_origin + "/remote"}
            if self.mailbox_code:
                result['mailbox_code'] = self.mailbox_code
            if self._grant and self._state == "authorizing":
                result.update({k: self._grant[k] for k in ("user_code", "verification_uri", "expires_in")})
                complete = verified_complete_uri(self._grant.get("verification_uri_complete"), self.config.issuer)
                if complete:
                    result["verification_uri_complete"] = complete
            if self._account and self._state == "awaiting_local_confirmation":
                result.update(account=dict(self._account), operation=self._operation, member_active=True)
            elif self._account and self._code == "remote_membership_required":
                result.update(account=dict(self._account), member_active=False)
            return result

    @property
    def remote_access(self):
        return self._access

    def begin_authorization(self):
        with self._lock:
            if self._worker and self._worker.is_alive():
                raise ConnectorError("remote_authorization_in_progress")
            self._oauth = self._account = self._status_match = None
            self._session_account = self._session_expected = None
            self._oauth_refresh = self._oauth_deadline = None
            self._stop.clear()
            self._state, self._code = "authorizing", "authorization_pending"
            self._worker = threading.Thread(target=self._authorize, name="remote-device-authorization", daemon=True)
            self._worker.start()
        return self.status()

    def begin_account_authorization(self, account):
        with self._lock:
            if self._worker and self._worker.is_alive():
                raise ConnectorError("remote_authorization_in_progress")
            self._oauth = self._account = self._status_match = None
            self._session_account = self._session_expected = None
            self._oauth_refresh = self._oauth_deadline = None
            try:
                with account.enrollment_session() as (epoch, identity, access):
                    with self.store.locked():
                        self._identity = self.keys.ensure(self.store)
                    self._prepare_enrollment(identity, access)
                    self._session_account = account
                    self._session_expected = (epoch, identity['issuer'], identity['sub'])
                    self._state, self._code = "awaiting_local_confirmation", "local_confirmation_required"
            except (ConnectorError, ProcessError, OSError, ValueError) as error:
                self._state, self._code = "unbound", getattr(error, "code", "remote_state_invalid")
                raise ConnectorError(self._code, getattr(error, "status", 0)) from None
            return self.status()

    def _prepare_enrollment(self, account, access):
        try:
            match = self.peer.request("POST", "/remote/desktop/enrollment/status", self._identity_body(), access)
        except ConnectorError as error:
            if error.status != 404:
                raise
            match = None
        credential = self.store.read("credentials.bin", protected=True)
        if credential and (not match or any(credential[key] != match.get(key) for key in ("device_id", "generation"))):
            raise ConnectorError("remote_disconnect_required", 409)
        pending = self.store.read("pending.json")
        if pending and not match:
            raise ConnectorError("remote_recovery_not_found")
        if match and not match.get("recoverable"):
            raise ConnectorError("device_not_recoverable")
        self._account = {"issuer": account["issuer"], "sub": account["sub"],
                         "name": str(account.get("name") or account["sub"])}
        self._status_match = match
        self._operation = "recover" if match else "bind"

    def _authorize(self):
        try:
            with self.store.locked():
                self._identity = self.keys.ensure(self.store)
            grant = self.peer.request("POST", "/auth/device", {"client_id": self.config.client_id, "scope": "openid profile"}, oauth=True)
            required = ("device_code", "user_code", "verification_uri", "expires_in")
            if any(k not in grant for k in required) or type(grant["expires_in"]) is not int or not 1 <= grant["expires_in"] <= 1800:
                raise ConnectorError("remote_grant_invalid")
            uri = urlsplit(grant["verification_uri"])
            issuer = urlsplit(self.config.issuer)
            if (uri.scheme, uri.netloc) != (issuer.scheme, issuer.netloc) or uri.username or uri.password or uri.fragment:
                raise ConnectorError("remote_verification_uri_invalid")
            interval = grant.get("interval", 5)
            if type(interval) is not int or not 1 <= interval <= 60:
                raise ConnectorError("remote_grant_invalid")
            with self._lock:
                self._grant = grant
            deadline = self.now() + grant["expires_in"]
            while not self._stop.wait(interval):
                if self.now() >= deadline:
                    raise ConnectorError("expired_token")
                try:
                    token = self.peer.request("POST", "/token", {"client_id": self.config.client_id,
                        "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": grant["device_code"]}, oauth=True)
                except ConnectorError as error:
                    if error.code == "authorization_pending":
                        continue
                    if error.code == "slow_down":
                        interval += 5
                        continue
                    raise
                access = token.get("access_token")
                if not isinstance(access, str) or not access or len(access) > 32768:
                    raise ConnectorError("remote_token_invalid")
                refresh, expires = token.get('refresh_token'), token.get('expires_in')
                if ((refresh is not None and (not isinstance(refresh, str) or not refresh or len(refresh) > 32768))
                        or (expires is not None and (type(expires) is not int or not 1 <= expires <= 86400))):
                    raise ConnectorError('remote_token_invalid')
                deadline = self.now() + expires if expires is not None else None
                identity = self.peer.request("GET", "/remote/desktop/identity", token=access)
                account = identity.get("account", {})
                if (not isinstance(account.get("sub"), str) or not account["sub"]
                        or account.get("issuer") != self.config.issuer):
                    raise ConnectorError("remote_identity_invalid")
                self._account = {"issuer": account["issuer"], "sub": account["sub"], "name": str(account.get("name") or account["sub"])}
                if identity.get("member_active") is not True:
                    raise ConnectorError("remote_membership_required")
                with self._lock:
                    if self._stop.is_set():
                        return
                    self._prepare_enrollment(account, access)
                    self._oauth = access
                    self._oauth_refresh, self._oauth_deadline = refresh, deadline
                    self._state, self._code = "awaiting_local_confirmation", "local_confirmation_required"
                return
        except (ConnectorError, ProcessError, OSError, ValueError) as error:
            with self._lock:
                self._oauth = None
                self._oauth_refresh = self._oauth_deadline = None
                self._state, self._code = "unbound", getattr(error, "code", "remote_state_invalid")
        finally:
            self._grant = None

    def _identity_body(self):
        return {k: self._identity[k] for k in ("installation_id", "public_key")}

    def _renew_enrollment_token(self):
        # Human confirmation may outlive the short device-flow access token.
        if self._oauth_deadline is None or self._oauth_deadline > self.now() + 30:
            return
        if not self._oauth_refresh:
            raise ConnectorError('remote_authorization_required')
        token = self.peer.request('POST', '/token', {'client_id': self.config.client_id,
            'grant_type': 'refresh_token', 'refresh_token': self._oauth_refresh}, oauth=True)
        access, expires = token.get('access_token'), token.get('expires_in')
        refresh = token.get('refresh_token', self._oauth_refresh)
        if (not isinstance(access, str) or not access or len(access) > 32768
                or not isinstance(refresh, str) or not refresh or len(refresh) > 32768
                or type(expires) is not int or not 1 <= expires <= 86400):
            raise ConnectorError('remote_token_invalid')
        identity = self.peer.request('GET', '/remote/desktop/identity', token=access)
        account = identity.get('account', {})
        if (not isinstance(account, dict) or account.get('issuer') != self._account['issuer']
                or account.get('sub') != self._account['sub']):
            raise ConnectorError('remote_identity_changed')
        if identity.get('member_active') is not True:
            raise ConnectorError('remote_membership_required')
        self._oauth, self._oauth_refresh = access, refresh
        self._oauth_deadline = self.now() + expires

    def confirm(self):
        with self._lock:
            if self._state != "awaiting_local_confirmation" or not (self._oauth or self._session_account):
                raise ConnectorError("remote_confirmation_required")
            self._state = "enrolling"
            try:
                if self._session_account:
                    with self._session_account.enrollment_session(self._session_expected) as (_, _, access):
                        self._complete_enrollment(access)
                else:
                    self._renew_enrollment_token()
                    identity = self.peer.request('GET', '/remote/desktop/identity', token=self._oauth)
                    account = identity.get('account', {})
                    if (not isinstance(account, dict) or account.get('issuer') != self._account['issuer']
                            or account.get('sub') != self._account['sub']):
                        raise ConnectorError('remote_identity_changed')
                    if identity.get('member_active') is not True:
                        raise ConnectorError('remote_membership_required')
                    self._complete_enrollment(self._oauth)
                self._state, self._code = "connecting", "connecting"
                return self.status()
            except (ConnectorError, ProcessError, OSError, ValueError, KeyError) as error:
                self._state, self._code = "unbound", getattr(error, "code", "remote_state_invalid")
                self._credentials = None
                raise ConnectorError(self._code) from None
            finally:
                self._oauth = self._account = None
                self._oauth_refresh = self._oauth_deadline = None
                self._session_account = self._session_expected = None

    def _complete_enrollment(self, access):
        with self.store.locked():
            body = self._identity_body()
            match = self._status_match
            if self._operation == "recover":
                body.update(device_id=match["device_id"], generation=match["generation"],
                            expected_credential_revision=match["credential_revision"])
                path = "/remote/desktop/enrollment/recover"
            else:
                body["name"] = "Windows computer"
                path = "/remote/desktop/enrollment"
            challenge = self.peer.request("POST", path, body, access)
            challenge_id = challenge.get("challenge_id", "")
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", challenge_id):
                raise ConnectorError("remote_challenge_invalid")
            payload = base64.b64decode(challenge["payload"], validate=True)
            expected = {"challenge_id": challenge_id, "operation": self._operation,
                        "installation_id": self._identity["installation_id"], "key_fingerprint": self._identity["key_fingerprint"]}
            if match:
                expected.update(target_device_id=match["device_id"], generation=match["generation"],
                                expected_credential_revision=match["credential_revision"])
            self.store.write("pending.json", expected)
            signature = self.keys.sign(self.store, payload)
            reply = self.peer.request("POST", f"/remote/desktop/enrollment/{challenge_id}/complete", {"signature": signature}, access)
            self._accept_reply(expected, reply)

    def _accept_reply(self, pending, reply):
        if self.store.read("pending.json") != pending:
            raise ConnectorError("remote_stale_response")
        revision = 1 if pending["operation"] == "bind" else pending["expected_credential_revision"] + 1
        if (type(reply.get("credential_revision")) is not int or reply["credential_revision"] != revision
                or not isinstance(reply.get("device_id"), str) or not reply["device_id"]
                or type(reply.get("generation")) is not int or reply["generation"] < 1
                or (pending["operation"] == "recover" and
                    (reply["device_id"] != pending["target_device_id"] or reply["generation"] != pending["generation"]))):
            raise ConnectorError("remote_revision_mismatch")
        previous = self.store.read("credentials.bin", protected=True)
        if previous and previous["credential_revision"] >= revision:
            raise ConnectorError("remote_stale_response")
        token = reply.get("control_token")
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43,172}", token):
            raise ConnectorError("remote_control_token_invalid")
        credential = {k: reply[k] for k in ("device_id", "generation", "credential_revision", "control_token")}
        # Persist before config: loss of either response is recovered by fresh OAuth + CAS.
        self.store.write("credentials.bin", credential, protected=True)
        config = self.peer.request("GET", "/remote/desktop/config", token=token)
        self._check_config(credential, config)
        self._credentials = credential
        self._set_access(credential, config)
        self.store.clear("pending.json")

    def _check_config(self, credential, config):
        if (type(config.get("generation")) is not int or type(config.get("credential_revision")) is not int
                or any(config.get(k) != credential[k] for k in ("device_id", "generation", "credential_revision"))):
            raise ConnectorError("remote_revision_mismatch")
        RemoteAccess(config["public_origin"], config["proxy_token"])
        return config

    def _identity_credential(self):
        if (self._state == 'revoked' or self._stop.is_set() or any(self.store.read(name) for name in
                ('pending.json', 'revocation.json', 'revocation_requested.json'))):
            return None
        return self.store.read('credentials.bin', protected=True)

    def current_binding(self):
        """Read current local authority without using health state or network IO."""
        # Mailbox delivery holds connector/store locks while entering workspace.
        # This read is also used inside workspace transactions; never invert that order.
        try:
            config = self.config
            first = self._identity_credential()
            second = self._identity_credential()
            if (not first or first != second or self.config != config
                    or self._state == 'revoked' or self._stop.is_set() or any(self.store.read(name) for name in
                        ('pending.json', 'revocation.json', 'revocation_requested.json'))):
                return None
            return dict(hub_origin=config.hub_origin, **{key: first[key]
                        for key in ('device_id', 'generation', 'credential_revision')})
        except (OSError, ConnectorError):
            return None

    def list_identity_contexts(self):
        with self._lock, self.store.locked():
            credential = self._identity_credential()
            config_snapshot = self.config
        if not credential:
            return []
        config = self._check_config(credential, self.peer.request(
            'GET', '/remote/desktop/config', token=credential['control_token']))
        result = self._identity_routes(config, credential, config_snapshot.hub_origin)
        with self._lock, self.store.locked():
            if self.config != config_snapshot or self._identity_credential() != credential:
                raise ConnectorError('remote_identity_context_changed')
        return result

    @staticmethod
    def _identity_routes(config, credential, hub_origin):
        fields = {'producer_id', 'channel_account_id', 'app_id', 'chat_id',
                  'project_id', 'device_id', 'generation'}
        contexts = config.get('automation_identity_contexts', [])
        if type(contexts) is not list:
            raise ConnectorError('remote_identity_context_invalid')
        seen, result = set(), []
        for context in contexts:
            if (type(context) is not dict or set(context) != fields
                    or any(type(context[key]) is not str or not context[key]
                           or len(context[key]) > 256 or any(ord(c) < 32 for c in context[key])
                           for key in fields - {'generation'})
                    or type(context['generation']) is not int
                    or context['generation'] != credential['generation']
                    or context['device_id'] != credential['device_id']
                    or context['producer_id'] in seen):
                raise ConnectorError('remote_identity_context_invalid')
            seen.add(context['producer_id'])
            result.append(dict(context, hub_origin=hub_origin))
        return result

    def _set_decision_context(self, credential, contexts):
        if not credential:
            self._decision_context = None
            self._decision_epoch += 1
            return
        routes = []
        for context in contexts:
            route = {key: value for key, value in context.items() if key != 'hub_origin'}
            encoded = json.dumps(route, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
            routes.append(dict(route, route_ref=hashlib.sha256(encoded.encode()).hexdigest()))
        self._decision_context = dict(hub_origin=self.config.hub_origin, routes=routes, **{
            key: credential[key] for key in ('device_id', 'generation', 'credential_revision')})
        self._decision_epoch += 1

    def decision_snapshot(self):
        """No IO or locks here: a workspace writer may be checking a grant."""
        context = self._decision_context
        credential = self._credentials
        if (context is None or not credential or self._state != 'online' or self._stop.is_set()
                or self.config.hub_origin != context['hub_origin']
                or any(credential[k] != context[k] for k in ('device_id', 'generation', 'credential_revision'))):
            return None
        return dict(context, routes=[dict(route) for route in context['routes']])

    def refresh_decision_context(self):
        """Refresh outside the writer. A newer heartbeat or disconnect wins a race."""
        with self._lock:
            if self._state != 'online' or self._stop.is_set():
                return None
            epoch = self._decision_epoch
            binding = self.current_binding()
        try:
            contexts = self.list_identity_contexts() if binding else []
        except (ConnectorError, OSError, ValueError, KeyError):
            contexts, binding = [], None
        with self._lock:
            if epoch != self._decision_epoch:
                return self.decision_snapshot()
            if binding is None or binding != self.current_binding():
                self._set_decision_context(None, [])
                return None
            self._set_decision_context(binding, contexts)
            return self.decision_snapshot()

    def identity_context(self, producer_id, project_id):
        for context in self.list_identity_contexts():
            if context['producer_id'] == producer_id and context['project_id'] == project_id:
                return context
        raise ConnectorError('remote_identity_context_unavailable')

    def register_identity_send(self, context, challenge):
        """Register one frozen challenge. The nonce is not stored, so this must not be retried."""
        hub_origin, expected = _frozen_identity_context(context)
        _identity_challenge(challenge)
        with self._lock, self.store.locked():
            credential = self._identity_credential()
            config_snapshot = self.config
        if (not credential or config_snapshot.hub_origin != hub_origin
                or credential['device_id'] != expected['device_id']
                or type(credential['generation']) is not int or credential['generation'] != expected['generation']):
            raise ConnectorError('remote_identity_context_changed', 409)
        response = self.peer.request('POST', '/remote/desktop/identity-send/register', {
            'producer_id': expected['producer_id'], 'challenge_id': challenge['challenge_id'],
            'nonce': challenge['nonce'], 'expires_at': challenge['expires_at'], 'expected_context': expected,
        }, credential['control_token'])
        with self._lock, self.store.locked():
            if self.config != config_snapshot or self._identity_credential() != credential:
                raise ConnectorError('remote_identity_context_changed')
        return _parse_identity_send_status(response, challenge['challenge_id'], expected)

    def identity_send_status(self, challenge_id):
        """Read one current-generation transport status. This does not grant a send or a role."""
        if type(challenge_id) is not str or not re.fullmatch(r'[0-9a-f]{32}', challenge_id):
            raise ConnectorError('remote_identity_send_invalid', 400)
        with self._lock, self.store.locked():
            credential = self._identity_credential()
            config_snapshot = self.config
        if not credential:
            raise ConnectorError('remote_identity_context_unavailable', 409)
        response = self.peer.request('POST', '/remote/desktop/identity-send/status',
                                     {'challenge_id': challenge_id}, credential['control_token'])
        with self._lock, self.store.locked():
            if self.config != config_snapshot or self._identity_credential() != credential:
                raise ConnectorError('remote_identity_context_changed')
        parsed = _parse_identity_send_status(response, challenge_id)
        if (parsed['context']['device_id'] != credential['device_id']
                or type(credential['generation']) is not int
                or parsed['context']['generation'] != credential['generation']):
            raise ConnectorError('remote_response_invalid')
        return parsed

    def prepare_access(self):
        """Load a confirmed private credential before starting the single runtime."""
        with self._lock, self.store.locked():
            if self.store.read("revocation.json") or self.store.read("revocation_requested.json"):
                return None
            if self.store.read("pending.json"):
                raise ConnectorError("remote_recovery_required")
            credential = self.store.read("credentials.bin", protected=True)
            if not credential:
                return None
            config = self._check_config(credential, self.peer.request("GET", "/remote/desktop/config", token=credential["control_token"]))
            self._credentials = credential
            self._set_access(credential, config)
            return self._access

    @property
    def health_identity(self):
        # Probe handlers must not wait on a heartbeat holding the connector lock.
        snapshot = self._health_identity
        return dict(snapshot) if snapshot else None

    def _set_access(self, credential, config):
        installation = self.store.read("installation.json")
        self._access = RemoteAccess(config["public_origin"], config["proxy_token"])
        self._health_identity = {"device_id": credential["device_id"], "generation": credential["generation"],
                                 "platform_installation_id": installation["installation_id"]}

    def _retire_remote_grants(self):
        self.store.write("revocation.json", {"remote_grant_cleanup_pending": True})
        if self._on_revoked is None:
            raise ConnectorError("remote_grant_cleanup_unverified")
        try:
            self._on_revoked()
        except Exception:
            raise ConnectorError("remote_grant_cleanup_unverified") from None
        self.store.clear("revocation.json")

    def resume_revocation_cleanup(self):
        """Product calls after runtime startup; a failed retirement survives EXE exit."""
        with self._lock, self.store.locked():
            requested = self.store.read("revocation_requested.json") is not None
            if requested or self.store.read("revocation.json"):
                self._state = "offline" if requested else "revoked"
                self._code = "remote_revoke_unconfirmed" if requested else "remote_grant_cleanup_unverified"
                self._retire_remote_grants()
                self._code = "remote_revoke_unconfirmed" if requested else "revoked"
            return self.status()

    def connect(self, http_port, ws_port, *, runtime_ready=True, stop_event=None):
        """Called by the product worker; no HTTP GET starts a tunnel or OAuth polling."""
        with self._lock:
            if self._stop.is_set() or stop_event is not None and stop_event.is_set():
                return self.status()
            # The authorization/confirmation path owns these stages until it yields.
            if self._state in {"authorizing", "awaiting_local_confirmation", "enrolling"}:
                return self.status()
            if self.store.read("revocation_requested.json"):
                self._state, self._code = "offline", "remote_revoke_unconfirmed"
                return self.status()
            if self.store.read("revocation.json"):
                self._state, self._code = "revoked", "remote_grant_cleanup_unverified"
            if self._state == "revoked" or self.now() < self._next_retry:
                return self.status()
            try:
                with self.store.locked():
                    if self.store.read("pending.json"):
                        raise ConnectorError("remote_recovery_required")
                    credential = self.store.read("credentials.bin", protected=True)
                    if not credential:
                        self._set_decision_context(None, [])
                        return self.status()
                    config = self._check_config(credential, self.peer.request("GET", "/remote/desktop/config", token=credential["control_token"]))
                    try:
                        contexts = self._identity_routes(config, credential, self.config.hub_origin)
                    except ConnectorError:
                        # A malformed producer catalog disables named actions only.
                        contexts = []
                    self._set_decision_context(credential, contexts)
                    if not runtime_ready:
                        raise ConnectorError("remote_runtime_unavailable")
                    access = RemoteAccess(config["public_origin"], config["proxy_token"])
                    if self._tunnel and not self._tunnel.running:
                        self._tunnel.close()
                        self._tunnel = None
                    if not self._tunnel:
                        tunnel_config = self._tunnel_config(config)
                        self._tunnel = self.tunnel_factory(tunnel_config)
                        self._tunnel.start(http_port, ws_port)
                    self._set_access(credential, config)
                    response = self.peer.request("POST", "/remote/desktop/heartbeat", {
                        "installation_id": self.store.read("installation.json")["installation_id"],
                        "runtime_ready": True}, credential["control_token"])
                    self._access, self._credentials = access, credential
                    self._state = response.get("state") if response.get("state") in {"online", "offline"} else "connecting"
                    self._code = self._state
                    self._failures = 0
                    self._poll_mailbox(credential, stop_event)
            except (ConnectorError, ProcessError, OSError, ValueError, KeyError) as error:
                self._disconnect()
                code = getattr(error, "code", "remote_connection_failed")
                if getattr(error, "status", 0) in {401, 403, 410}:
                    self._state = "revoked"
                    self._code = "remote_authorization_required"
                    try:
                        self._retire_remote_grants()
                    except ConnectorError as cleanup:
                        self._code = cleanup.code
                else:
                    self._state, self._code = "offline", code
                    self._failures += 1
                    self._next_retry = self.now() + min(60, 2 ** min(self._failures, 6))
            return self.status()

    def publish_waiting_card(self, card):
        credential = self.store.read('credentials.bin', protected=True)
        if not credential or not credential.get('control_token'):
            return None
        return self.peer.request('POST', '/remote/desktop/automation/card', card, credential['control_token'])

    def _selected_mailbox_request(self, binding, path, body=None):
        fields = ('device_id', 'generation', 'credential_revision')
        if (not isinstance(binding, dict) or not binding.get('hub_origin')
                or type(binding.get('device_id')) is not str or not 1 <= len(binding['device_id']) <= 256
                or any(type(binding.get(k)) is not int or binding[k] < 1 for k in fields[1:])):
            raise ConnectorError('remote_mailbox_binding_changed', 409)
        expected = {key: binding[key] for key in fields}
        origin = binding['hub_origin']

        def matches(value):
            return isinstance(value, dict) and all(
                type(value.get(k)) is type(v) and value[k] == v for k, v in expected.items())

        def authority():
            with self._lock, self.store.locked():
                credential = self._identity_credential()
                if (self.config.hub_origin != origin or binding.get('hub_origin') != origin
                        or not matches(binding) or not matches(credential)):
                    raise ConnectorError('remote_mailbox_binding_changed', 409)
                return self.config, self.peer, credential

        config, peer, credential = authority()

        def request(method, endpoint, content=None):
            # Keep network waits outside both locks, including when recovering a pending ACK.
            try:
                return peer.request(method, endpoint, content, credential['control_token'])
            finally:
                if authority() != (config, peer, credential):
                    raise ConnectorError('remote_mailbox_binding_changed', 409)

        if path.endswith('/ack'):
            return request('POST', path, body)
        remote = request('GET', '/remote/desktop/config')
        if not matches(remote):
            raise ConnectorError('remote_mailbox_binding_changed', 409)
        version = remote.get('automation_claim_selected_version')
        supported = type(version) is int and version == 2
        if path.endswith('/config'):
            return supported
        if not supported:
            raise ConnectorError('remote_mailbox_selection_unsupported', 404)
        if authority() != (config, peer, credential):
            raise ConnectorError('remote_mailbox_binding_changed', 409)
        try:
            return request('POST', path, dict(body, **expected, selection_version=2))
        except ConnectorError as error:
            # A legacy route rejects the additional version field. Never retry without it.
            if error.status in (404, 405) or (error.status == 400 and error.code == 'invalid_request_fields'):
                raise ConnectorError('remote_mailbox_selection_unsupported', error.status) from None
            raise

    def supports_selected_claim(self, binding):
        """Check the current Hub before inspecting the ordered inbox."""
        return self._selected_mailbox_request(binding, '/remote/desktop/config')

    def claim_selected(self, binding, expected_message_id, event_id):
        """Request only the inspected event under the ordered selection protocol."""
        if any(type(v) is not str or not 1 <= len(v) <= 256 for v in (expected_message_id, event_id)):
            raise ConnectorError('invalid_mailbox_selection', 400)
        reply = self._selected_mailbox_request(binding, '/remote/desktop/automation/claim-selected', {
            'expected_message_id': expected_message_id, 'event_id': event_id})
        if not isinstance(reply, dict) or set(reply) != {'message'}:
            raise ConnectorError('remote_mailbox_response_invalid')
        message = reply['message']
        if message is not None and (not isinstance(message, dict) or message.get('id') != expected_message_id
                                    or message.get('event_id') != event_id):
            raise ConnectorError('remote_mailbox_response_invalid')
        return message

    def acknowledge_selected(self, binding, message_id, lease_id):
        """Confirm one persisted lease even if the Hub no longer advertises selection."""
        if any(type(v) is not str or not 1 <= len(v) <= 128 for v in (message_id, lease_id)):
            raise ConnectorError('invalid_mailbox_ack', 400)
        reply = self._selected_mailbox_request(binding, '/remote/desktop/automation/ack',
                                               {'message_id': message_id, 'lease_id': lease_id})
        if reply != {'id': message_id, 'state': 'acknowledged'}:
            raise ConnectorError('remote_mailbox_response_invalid')
        return reply

    def _poll_mailbox(self, credential, stop_event):
        if self.mailbox_sink is None:
            return
        def current():
            return (not self._stop.is_set() and not (stop_event and stop_event.is_set())
                    and not self.store.read('revocation_requested.json')
                    and not self.store.read('revocation.json')
                    and not self.store.read('pending.json')
                    and self.store.read('credentials.bin', protected=True) == credential)
        if not current():
            return
        binding = {'hub_origin': self.config.hub_origin,
                   **{key: credential[key] for key in ('device_id', 'generation', 'credential_revision')}}
        ack = None
        try:
            ack = self.mailbox_sink.pending_ack(binding)
            messages = []
            if ack is None:
                response = self.peer.request('POST', '/remote/desktop/automation/claim', {'limit': 8},
                                             credential['control_token'])
                if not current():
                    return
                messages = _mailbox_messages(response)
                if not messages:
                    self.mailbox_code = None
                    return
            else:
                messages = [None]
            for message in messages:
                if not current():
                    return
                if ack is None:
                    try:
                        ack = self.mailbox_sink.receive(binding, message)['ack']
                    except ValueError as error:
                        if str(error) in ('remote_mailbox_conflict', 'remote_mailbox_message_invalid'):
                            self._dead_letter(credential, message, str(error))
                            self.mailbox_code = 'remote_mailbox_dead_lettered'
                            ack = None
                            continue
                        raise
                    wake = getattr(self, 'on_mailbox', None)
                    if callable(wake):
                        try:
                            wake()
                        except Exception:
                            self.mailbox_code = 'remote_mailbox_wake_failed'
                if not current():
                    return
                response = self.peer.request('POST', '/remote/desktop/automation/ack', ack,
                                             credential['control_token'])
                if not current():
                    return
                if response != {'id': ack['message_id'], 'state': 'acknowledged'}:
                    raise ValueError('remote_mailbox_response_invalid')
                self.mailbox_sink.acknowledge(binding, ack['message_id'], ack['lease_id'])
                self.mailbox_code = None
                ack = None
        except ConnectorError as error:
            if error.status in (401, 403, 410):
                raise
            if error.status == 409 and ack is not None:
                try:
                    self.mailbox_sink.expire_lease(binding, ack['message_id'], ack['lease_id'])
                except Exception:
                    self.mailbox_code = 'remote_mailbox_receipt_failed'
                    return
            self.mailbox_code = 'remote_mailbox_transport_failed'
        except Exception:
            # Receipt failure must not tear down a healthy tunnel or expose message data.
            self.mailbox_code = 'remote_mailbox_receipt_failed'

    def _dead_letter(self, credential, message, reason):
        if not isinstance(message, dict) or not isinstance(message.get('id'), str) or not isinstance(message.get('lease_id'), str):
            raise ValueError('remote_mailbox_message_invalid')
        response = self.peer.request('POST', '/remote/desktop/automation/reject',
                                     {'message_id': message['id'], 'lease_id': message['lease_id'], 'reason': reason},
                                     credential['control_token'])
        if response != {'id': message['id'], 'state': 'dead_lettered'}:
            raise ValueError('remote_mailbox_response_invalid')

    def _tunnel_config(self, config):
        host, user, port = config["ssh"]["host"], config["ssh"]["user"], config["ssh"]["port"]
        if (not isinstance(host, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,252}", host)
                or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", user)
                or type(port) is not int or not 1 <= port <= 65535):
            raise ConnectorError("remote_ssh_configuration_invalid")
        hostkey = config["ssh"]["host_key"]
        if not isinstance(hostkey, str) or not re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/]{68}", hostkey):
            raise ConnectorError("remote_host_key_invalid")
        known = self.store.root / "known_hosts"
        known.write_text(f"[{host}]:{port} {hostkey}\n", encoding="utf-8")
        path = self.store.root / "ssh_config"
        key = self.store.root / "device_ed25519"
        def quote(value):
            value = str(value).replace("\\", "/")
            if any(c in value for c in '\r\n\0"'):
                raise ConnectorError("remote_ssh_path_invalid")
            return '"' + value + '"'
        path.write_text(f"Host ce-device\n HostName {host}\n User {user}\n Port {port}\n"
            f" IdentityFile {quote(key)}\n IdentitiesOnly yes\n UserKnownHostsFile {quote(known)}\n"
            " GlobalKnownHostsFile none\n PasswordAuthentication no\n KbdInteractiveAuthentication no\n", encoding="utf-8")
        return TunnelConfig(self.config.ssh_executable, path, "ce-device", config["remote_http_port"], config["remote_ws_port"])

    def revoke(self):
        with self._lock, self.store.locked():
            credential = self.store.read("credentials.bin", protected=True)
            if not credential:
                raise ConnectorError("remote_authorization_required")
            self.store.write("revocation_requested.json", {"server_revoke_unconfirmed": True})
            # Preserve local cleanup before a response can permit either old file's removal.
            self.store.write("revocation.json", {"remote_grant_cleanup_pending": True})
            self._disconnect()
            try:
                if credential:
                    self.peer.request("POST", "/remote/desktop/revoke", {}, credential["control_token"])
            except ConnectorError:
                self._state, self._code = "offline", "remote_revoke_unconfirmed"
                try:
                    self._retire_remote_grants()
                except ConnectorError:
                    pass
                raise ConnectorError("remote_revoke_unconfirmed") from None
            self.store.clear("revocation_requested.json")
            self._state, self._code = "revoked", "revoked"
            self._credentials = None
            self.store.clear("credentials.bin")
            try:
                self._retire_remote_grants()
            except ConnectorError as cleanup:
                self._code = cleanup.code
                raise

    def _disconnect(self):
        self._set_decision_context(None, [])
        self._access = None
        self._health_identity = None
        tunnel, self._tunnel = self._tunnel, None
        if tunnel:
            try:
                tunnel.close()
            except (ProcessError, OSError, RuntimeError):
                self._state, self._code = "offline", "remote_tunnel_cleanup_unverified"
                raise ConnectorError(self._code) from None

    def close(self):
        self._stop.set()
        if self._worker:
            self._worker.join(timeout=16)
            if self._worker.is_alive():
                raise ConnectorError("remote_worker_cleanup_unverified")
        with self._lock:
            self._oauth = self._account = self._grant = None
            self._oauth_refresh = self._oauth_deadline = None
            self._session_account = self._session_expected = None
            self._disconnect()
