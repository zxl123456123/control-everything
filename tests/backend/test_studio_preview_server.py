"""HTTP boundary checks for the standalone developer preview."""

import json
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import threading
import unittest

from tools.scripts.preview_studio import PreviewHandler, RESOURCES
from control_everything.http.workbench import STUDIO_RESOURCES


class StudioPreviewServerTests(unittest.TestCase):
    def test_account_module_and_styles_have_precise_product_routes(self):
        self.assertEqual(STUDIO_RESOURCES['/remote/account-device.js'],
                         ('account-device.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(STUDIO_RESOURCES['/remote/remote-account.css'],
                         ('remote-account.css', 'text/css; charset=utf-8'))
        self.assertFalse(any('identity-theme' in name for name, _ in STUDIO_RESOURCES.values()))
        self.assertNotIn('/remote/*', STUDIO_RESOURCES)

    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), PreviewHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def request(self, path, method="GET"):
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=2)
        try:
            connection.request(method, path)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_only_declared_resources_are_served(self):
        for path, (_filename, expected_type) in RESOURCES.items():
            with self.subTest(path=path):
                status, headers, content = self.request(path)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Content-Type"], expected_type)
                self.assertEqual(int(headers["Content-Length"]), len(content))
                self.assertNotIn("\ufffd", content.decode("utf-8"))
                self.assertEqual(headers["Cache-Control"], "no-store")

    def test_private_files_directories_and_query_paths_are_not_exposed(self):
        for path in ["/AGENTS.md", "/.git/config", "/web/workspace/", "/work/", "/api/workspace/agents",
                     "/../AGENTS.md", "/%2e%2e/AGENTS.md", "/studio-preview.js?token=synthetic"]:
            with self.subTest(path=path):
                status, _headers, content = self.request(path)
                self.assertEqual(status, 404)
                self.assertNotIn(b"synthetic", content)

    def test_story_url_can_be_reopened_but_unknown_events_are_not_published(self):
        path = "/hot/story/840b7bfa-805e-41d3-b87e-0ba20fb08d69"
        events = json.loads(self.request("/hot-story-data.json")[2])["events"]
        shell = self.request("/hot")[2]
        for story_id in events:
            with self.subTest(story_id=story_id):
                status, headers, body = self.request("/hot/story/" + story_id + "?tab=timeline")
                self.assertEqual(status, 200)
                self.assertEqual(body, shell.replace(b'<html ', f'<html data-hot-event="{story_id}" '.encode(), 1))
                self.assertIn("connect-src 'self'", headers["Content-Security-Policy"])
        for unknown in ("/hot/story/", "/hot/story/missing?tab=timeline", path + "/extra"):
            self.assertEqual(self.request(unknown)[0], 404)

    def test_only_explicit_published_hot_pages_can_be_embedded(self):
        story = "/hot/story/840b7bfa-805e-41d3-b87e-0ba20fb08d69"
        for page in ("/news", "/hot", story):
            plain = self.request(page)[1]["Content-Security-Policy"]
            self.assertIn("frame-ancestors 'none'", plain)
            self.assertIn("frame-src 'none'", plain)
            status, headers, _ = self.request(page + "?embedded=1")
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Security-Policy"], plain.replace("frame-ancestors 'none'", "frame-ancestors 'self'"))
        embed = "/news?embedded=1&view=hot"
        self.assertEqual(self.request("/news")[2], self.request("/hot")[2])
        status, headers, body = self.request(embed)
        self.assertEqual(body, self.request("/news?embedded=1")[2])
        self.assertEqual(status, 200)
        self.assertIn("frame-ancestors 'self'", headers["Content-Security-Policy"])
        self.assertIn(b'data-hot-embedded', body)
        self.assertNotIn(b'data-daily-hot', body)
        for path in ("/hot.js?embedded=1", "/hot?embedded=1&extra=1", "/hot/story/missing?embedded=1", embed + "&event=bad"):
            self.assertEqual(self.request(path)[0], 404)
        self.assertIn("frame-ancestors 'none'", self.request(story + "?embedded=1&extra=1")[1]["Content-Security-Policy"])

    def test_head_and_csp_do_not_enable_outer_business_requests(self):
        status, headers, content = self.request("/", "HEAD")
        self.assertEqual(status, 200)
        self.assertEqual(content, b"")
        self.assertIn("connect-src 'none'", headers["Content-Security-Policy"])
        origin = f"http://127.0.0.1:{self.server.server_port}"
        self.assertIn(f"frame-src {origin}/news {origin}/hot {origin}/hot/story/;", headers["Content-Security-Policy"])
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
        self.assertEqual(self.request("/", "POST")[0], 501)


if __name__ == "__main__":
    unittest.main()
