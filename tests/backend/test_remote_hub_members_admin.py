"""Admin member console: roster, enable/disable and device revoke are admin-only and leak no secrets."""

import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from control_everything.http.remote_hub import build_server
from control_everything.integrations.remote_hub.identity import HubError, Identity
from .test_remote_hub_support import A, B, bind, KEY, KEY_B, service

C = Identity(A.issuer, "account-c", A.azp, 10000)
SECRET_FIELDS = ("public_key", "key_fingerprint", "proxy_secret", "control_token_hash", "http_port", "ws_port",
                 "installation_id", "route_proof", "synthetic-internal-proof", "token")


class Identities:
    def __init__(self):
        self.people = {"token-a": A, "token-b": B}

    def authenticate(self, token, kind, trusted_sub=None):
        identity = self.people.get(token)
        if identity is None or (trusted_sub is not None and trusted_sub != identity.sub):
            raise HubError("invalid_identity", 401)
        return identity


class MembersAdminTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.hub = service(Path(temporary.name) / "hub.db")
        self.hub.admin_subjects = frozenset([(A.issuer, A.sub)])
        self.hub.store.set_member(C)

    def error(self, code, function, *args):
        with self.assertRaises(HubError) as caught:
            function(*args)
        self.assertEqual(caught.exception.code, code)

    def test_roster_lists_members_devices_and_sessions_without_secrets(self):
        bind(self.hub, B, "synthetic-installation-0002", KEY_B)
        self.hub.session(B, "")
        page = self.hub.admin_roster(A)
        self.assertEqual((page["total"], page["limit"], page["offset"]), (3, 25, 0))
        rows = {row["sub"]: row for row in page["items"]}
        self.assertEqual(set(rows), {"account-a", "account-b", "account-c"})
        self.assertTrue(rows["account-a"]["admin"])
        self.assertFalse(rows["account-b"]["admin"])
        self.assertEqual(rows["account-b"]["sessions"], 1)
        self.assertEqual(rows["account-b"]["last_active"], 1000)
        self.assertEqual(rows["account-b"]["devices"][0]["state"], "provisioned")
        self.assertEqual(rows["account-c"]["devices"], [])
        self.assertIsNone(rows["account-c"]["last_active"])
        text = json.dumps(page)
        for field in SECRET_FIELDS:
            self.assertNotIn(field, text)

    def test_roster_pagination_and_stale_online_state(self):
        result = bind(self.hub, B, "synthetic-installation-0002", KEY_B)
        self.hub.heartbeat(result["control_token"], "synthetic-installation-0002", True)
        row = next(r for r in self.hub.admin_roster(A)["items"] if r["sub"] == "account-b")
        self.assertEqual(row["devices"][0]["state"], "online")
        self.hub.store.clock = lambda: 1100
        row = next(r for r in self.hub.admin_roster(A)["items"] if r["sub"] == "account-b")
        self.assertEqual(row["devices"][0]["state"], "offline")
        page = self.hub.admin_roster(A, limit=1, offset=2)
        self.assertEqual((len(page["items"]), page["total"]), (1, 3))
        for limit, offset in ((0, 0), (101, 0), (1, -1), ("1", 0), (True, 0)):
            self.error("invalid_pagination", self.hub.admin_roster, A, limit, offset)

    def test_roster_names_come_from_the_optional_directory_and_survive_its_outage(self):
        self.assertIsNone(self.hub.admin_roster(A)["items"][0]["name"])
        self.assertFalse(self.hub.admin_roster(A)["names_available"])
        directory = self.hub.user_directory = Mock(issuer=A.issuer)
        directory.page.return_value = ([{"sub": "account-b", "name": "Bea"}], 1)
        rows = {r["sub"]: r for r in self.hub.admin_roster(A)["items"]}
        self.assertEqual(rows["account-b"]["name"], "Bea")
        self.assertIsNone(rows["account-c"]["name"])
        directory.page.side_effect = HubError("member_directory_unavailable", 503)
        self.assertEqual(len(self.hub.admin_roster(A)["items"]), 3)

    def test_non_admin_cannot_read_or_change_members(self):
        self.error("admin_required", self.hub.admin_roster, B)
        self.error("admin_required", self.hub.set_member_status, B, "account-c", "disabled")
        self.assertEqual(self.hub.admin_roster(A)["items"][2]["membership"], "active")

    def test_disabled_admin_and_alias_cannot_read_or_write(self):
        alias = Identity(A.issuer, "admin-alias", A.azp, 10000)
        self.hub.store.link_identity(self.hub.store.account_id(A), alias.issuer, alias.sub)
        self.hub.store.set_member(A, "disabled")
        self.hub.user_directory = Mock(issuer=A.issuer)
        for actor in (A, alias):
            self.error("membership_required", self.hub.admin_roster, actor)
            self.error("membership_required", self.hub.set_member_status, actor, C.sub, "disabled")
        self.hub.user_directory.page.assert_not_called()
        self.assertEqual(self.hub.store.member_status(C), "active")

    def test_admin_disabled_during_directory_read_receives_no_roster(self):
        directory = self.hub.user_directory = Mock(issuer=A.issuer)
        def disable_admin(*_):
            self.hub.store.set_member(A, "disabled")
            return [], 0
        directory.page.side_effect = disable_admin
        self.error("membership_required", self.hub.admin_roster, A)

    def test_retry_is_idempotent_and_only_the_target_needs_a_new_session(self):
        def session_cookie(user):
            _, header = self.hub.session(user, "")
            return header.split(";", 1)[0].split("=", 1)[1]
        other = session_cookie(B)
        original = session_cookie(C)
        self.hub.set_member_status(A, C.sub, "disabled")
        self.error("session_required", self.hub.sessions.validate, C, original)
        while_disabled = session_cookie(C)
        self.hub.set_member_status(A, C.sub, "disabled")
        self.hub.sessions.validate(C, while_disabled)
        self.error("membership_required", self.hub.require_member, C)
        self.hub.set_member_status(A, C.sub, "active")
        for old_cookie in (original, while_disabled):
            self.error("session_required", self.hub.sessions.validate, C, old_cookie)
        restored = session_cookie(C)
        self.hub.set_member_status(A, C.sub, "active")
        self.hub.sessions.validate(C, restored)
        self.hub.sessions.validate(B, other)
        self.hub.require_member(C)

    def test_disable_blocks_access_ends_sessions_and_enable_restores(self):
        def open_studio(identity, cookie):
            return self.hub.authorize(identity, cookie, method="GET", uri="/studio")

        def new_session(member):
            account, header = self.hub.session(member, "")
            return account, header.split(";", 1)[0].split("=", 1)[1]

        enrollments = {}
        for member, installation, key in ((B, "synthetic-installation-0002", KEY_B),
                                           (C, "synthetic-installation-0003", KEY)):
            enrollment = bind(self.hub, member, installation, key)
            self.hub.heartbeat(enrollment["control_token"], installation, True)
            enrollments[member.sub] = enrollment

        def assert_own_studio(member, account, cookie):
            own_device = enrollments[member.sub]
            self.assertEqual(account["membership"], "active")
            self.assertEqual(account["device"]["device_id"], own_device["device_id"])
            route = open_studio(member, cookie)
            self.assertEqual(route["X-CE-Upstream"], f'127.0.0.1:{own_device["config"]["remote_http_port"]}')

        cookies = {}
        for member in (B, C):
            account, cookie = new_session(member)
            cookies[member.sub] = cookie
            assert_own_studio(member, account, cookie)

        self.hub.set_member_status(A, C.sub, "disabled")
        self.error("membership_required", open_studio, C, cookies[C.sub])
        disabled_account, disabled_cookie = new_session(C)
        self.assertEqual(disabled_account["membership"], "disabled")
        self.error("membership_required", open_studio, C, disabled_cookie)

        other_account, _ = self.hub.session(B, cookies[B.sub])
        assert_own_studio(B, other_account, cookies[B.sub])

        self.hub.set_member_status(A, C.sub, "active")
        self.error("session_required", open_studio, C, cookies[C.sub])
        restored_account, new_cookie = new_session(C)
        assert_own_studio(C, restored_account, new_cookie)

    def test_disable_validation_and_guards(self):
        self.error("cannot_change_admin", self.hub.set_member_status, A, "account-a", "disabled")
        self.error("member_not_found", self.hub.set_member_status, A, "nobody", "disabled")
        self.assertIsNone(self.hub.store.account_id(Identity(A.issuer, "nobody", A.azp, 10000)))
        self.error("invalid_member_status", self.hub.set_member_status, A, "account-c", "deleted")
        for sub in ("", None, 5, "x" * 257, "bad\nsub", "\ud800"):
            self.error("invalid_member", self.hub.set_member_status, A, sub, "disabled")
        self.hub.set_member_status(A, "account-c", "disabled")
        self.assertEqual(self.hub.admin_roster(A)["items"][2]["membership"], "disabled")

    def test_linked_identities_share_membership_and_admin_protection(self):
        alias = Identity(A.issuer, "alias-admin", A.azp, 10000)
        self.hub.store.link_identity(self.hub.store.account_id(A), alias.issuer, alias.sub)
        page = self.hub.admin_roster(alias)
        self.assertEqual(page["total"], 3)
        self.assertTrue(next(row for row in page["items"] if row["sub"] == A.sub)["admin"])
        self.error("cannot_change_admin", self.hub.set_member_status, A, alias.sub, "disabled")
        linked = Identity("https://next-id.example.test", "new-sub", A.azp, 10000)
        self.hub.store.link_identity(self.hub.store.account_id(C), linked.issuer, linked.sub)
        _, cookie = self.hub.session(linked, "")
        token = cookie.split(";")[0].split("=", 1)[1]
        self.hub.set_member_status(alias, C.sub, "disabled")
        self.error("session_required", self.hub.sessions.validate, linked, token)
        self.error("membership_required", self.hub.require_member, linked)
        self.hub.set_member_status(alias, C.sub, "active")
        self.hub.require_member(linked)

    def test_roster_and_status_work_after_legacy_database_migration(self):
        from .test_remote_hub_account_id import legacy_database
        for version in (1, 2):
            with self.subTest(version=version), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "hub.db"
                legacy_database(path, version)
                hub = service(path, admin_subjects=[(A.issuer, A.sub)])
                page = hub.admin_roster(A)
                self.assertEqual(page["total"], 2)
                self.assertEqual(len(page["items"][0]["devices"]), 2)
                hub.set_member_status(A, B.sub, "disabled")
                self.assertEqual(hub.store.member_status(B), "disabled")
                hub.set_member_status(A, B.sub, "active")
                self.assertEqual(hub.store.member_status(B), "active")

    def test_disable_rolls_back_if_session_invalidation_fails(self):
        with patch.object(self.hub.store, "invalidate_account_sessions", side_effect=RuntimeError("synthetic failure")):
            with self.assertRaises(RuntimeError):
                self.hub.set_member_status(A, C.sub, "disabled")
        self.assertEqual(self.hub.store.member_status(C), "active")

    def test_roster_and_status_keep_same_subject_from_other_issuer_isolated(self):
        stranger = Identity("https://other-id.example.test", C.sub, C.azp, 10000)
        self.hub.store.set_member(stranger)
        self.assertEqual(self.hub.admin_roster(A)["total"], 3)
        self.hub.set_member_status(A, C.sub, "disabled")
        self.assertEqual(self.hub.store.member_status(stranger), "active")

    def test_admin_can_revoke_a_members_device_and_non_owner_cannot(self):
        result = bind(self.hub, B, "synthetic-installation-0002", KEY_B)
        self.error("device_not_found", self.hub.revoke, C, result["device_id"])
        self.assertEqual(self.hub.revoke(A, result["device_id"])["state"], "revoked")
        row = next(r for r in self.hub.admin_roster(A)["items"] if r["sub"] == "account-b")
        self.assertEqual(row["devices"][0]["state"], "revoked")
        self.assertFalse(row["devices"][0]["cleanup_failed"])
        self.error("device_not_found", self.hub.revoke, A, "0" * 24)


class MembersAdminHTTPTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.hub = service(Path(temporary.name) / "hub.db")
        self.hub.identities = Identities()
        self.hub.admin_subjects = frozenset([(A.issuer, A.sub)])
        self.hub.store.set_member(C)
        self.server = build_server(("127.0.0.1", 0), self.hub)
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (self.server.shutdown(), self.server.server_close(), thread.join(timeout=2)))

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=2)
        self.addCleanup(connection.close)
        data = json.dumps(body) if body is not None else None
        extra = {"Content-Type": "application/json"} if body is not None else {}
        connection.request(method, path, data, {**extra, **(headers or {})})
        response = connection.getresponse()
        return response.status, json.loads(response.read()), dict(response.getheaders())

    def login(self, token, sub, with_csrf=True):
        headers = {"X-Auth-Request-Access-Token": token, "X-Auth-Request-User": sub, "X-CE-Route-Proof": self.hub.route_proof}
        _, session, extra = self.request("GET", "/remote/api/session", headers=headers)
        headers["Cookie"] = extra["Set-Cookie"].split(";", 1)[0]
        if with_csrf:
            headers["X-CE-CSRF"] = session["csrf"]
        return headers

    def test_roster_requires_login_session_csrf_and_admin(self):
        path = "/remote/api/admin/roster?limit=25&offset=0"
        self.assertEqual(self.request("GET", path)[0], 403)  # no proxy proof
        anonymous = {"X-Auth-Request-Access-Token": "token-a", "X-Auth-Request-User": A.sub, "X-CE-Route-Proof": self.hub.route_proof}
        self.assertEqual(self.request("GET", path, headers=anonymous)[0], 401)  # no session cookie
        admin = self.login("token-a", A.sub)
        self.assertEqual(self.request("GET", path, headers=self.login("token-a", A.sub, False))[0], 403)  # no CSRF
        status, page, extra = self.request("GET", path, headers=admin)
        self.assertEqual((status, page["total"], extra["Cache-Control"]), (200, 3, "no-store"))
        self.assertEqual(self.request("GET", path, headers={**admin, "Origin": "https://elsewhere.example.test"})[0], 403)
        member = self.login("token-b", B.sub)
        status, body, _ = self.request("GET", path, headers=member)
        self.assertEqual((status, body["error"]), (403, "admin_required"))
        self.assertNotIn("items", body)
        for bad in ("?limit=0", "?limit=101", "?foo=1", "?limit=1&limit=2"):
            self.assertEqual(self.request("GET", "/remote/api/admin/roster" + bad, headers=admin)[0], 400)
        self.assertEqual(self.request("POST", "/remote/api/admin/roster", {}, admin)[0], 405)

    def test_status_change_needs_csrf_origin_admin_and_exact_fields(self):
        path, body = "/remote/api/admin/members/status", {"sub": "account-c", "status": "disabled"}
        admin = self.login("token-a", A.sub)
        origin = {"Origin": self.hub.public_origin}
        self.assertEqual(self.request("POST", path, body, {**admin, **origin, "X-CE-CSRF": "wrong"})[0], 403)
        self.assertEqual(self.request("POST", path, body, admin)[0], 403)  # missing Origin
        self.assertEqual(self.request("POST", path, body, {**admin, "Origin": "null"})[0], 403)
        member = self.login("token-b", B.sub)
        status, answer, _ = self.request("POST", path, body, {**member, **origin})
        self.assertEqual((status, answer["error"]), (403, "admin_required"))
        self.assertEqual(self.hub.admin_roster(A)["items"][2]["membership"], "active")
        self.assertEqual(self.request("POST", path, {"sub": "account-c"}, {**admin, **origin})[0], 400)
        self.assertEqual(self.request("POST", path, {**body, "extra": 1}, {**admin, **origin})[0], 400)
        for suffix in ("?", "?offset=0"):
            self.assertEqual(self.request("POST", path + suffix, body, {**admin, **origin})[0], 400)
        self.assertEqual(self.request("POST", path, {"sub": "account-a", "status": "disabled"}, {**admin, **origin})[0], 409)
        status, answer, _ = self.request("POST", path, body, {**admin, **origin})
        self.assertEqual((status, answer), (200, {"sub": "account-c", "membership": "disabled"}))
        self.assertEqual(self.request("POST", path, {"sub": "ghost", "status": "active"}, {**admin, **origin})[0], 404)

    def test_member_revoke_route_is_admin_or_owner_only_over_http(self):
        result = bind(self.hub, B, "synthetic-installation-0002", KEY_B)
        path, origin = f"/remote/api/devices/{result['device_id']}/revoke", {"Origin": self.hub.public_origin}
        self.hub.identities.people["token-c"] = C
        stranger = self.login("token-c", C.sub)
        self.assertEqual(self.request("POST", path, {}, {**stranger, **origin})[0], 404)
        admin = self.login("token-a", A.sub)
        status, answer, _ = self.request("POST", path, {}, {**admin, **origin})
        self.assertEqual((status, answer["state"]), (200, "revoked"))


if __name__ == "__main__":
    unittest.main()
