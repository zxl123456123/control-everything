"""Serve the Studio and hot-news previews; integrated testing uses preview_workbench.py."""

import argparse
from html import escape
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2] / "web" / "workspace"
RESOURCES = {
    "/news-collection-progress.css": ("news-collection-progress.css", "text/css; charset=utf-8"),
    "/news": ("hot.html", "text/html; charset=utf-8"),
    "/hot": ("hot.html", "text/html; charset=utf-8"),
    "/hot-daily.js": ("hot-daily.js", "text/javascript; charset=utf-8"),
    "/news-settings.js": ("news-settings.js", "text/javascript; charset=utf-8"),
    "/hot-source-settings.js": ("hot-source-settings.js", "text/javascript; charset=utf-8"),
    "/hot-source-settings.css": ("hot-source-settings.css", "text/css; charset=utf-8"),
    "/hot-story-data.json": ("hot-story-data.json", "application/json; charset=utf-8"),
    "/hot-story-data.js": ("hot-story-data.js", "text/javascript; charset=utf-8"),
    "/hot-story.js": ("hot-story.js", "text/javascript; charset=utf-8"),
    "/hot-story.css": ("hot-story.css", "text/css; charset=utf-8"),
    "/hot.css": ("hot.css", "text/css; charset=utf-8"),
    "/hot-cards.css": ("hot-cards.css", "text/css; charset=utf-8"),
    "/hot-data.js": ("hot-data.js", "text/javascript; charset=utf-8"),
    "/hot.js": ("hot.js", "text/javascript; charset=utf-8"),
    "/ui-theme.js": ("ui-theme.js", "text/javascript; charset=utf-8"),
    "/ui-dialog.js": ("ui-dialog.js", "text/javascript; charset=utf-8"),
    "/studio-shell.js": ("studio-shell.js", "text/javascript; charset=utf-8"),
    "/studio-pet-settings.js": ("studio-pet-settings.js", "text/javascript; charset=utf-8"),
    "/studio-members-admin.js": ("studio-members-admin.js", "text/javascript; charset=utf-8"),
    "/news-surface.js": ("news-surface.js", "text/javascript; charset=utf-8"),
    "/news-pets.js": ("news-pets.js", "text/javascript; charset=utf-8"),
    "/news-pet-dial.js": ("news-pet-dial.js", "text/javascript; charset=utf-8"),
    "/news-pet-wheel.js": ("news-pet-wheel.js", "text/javascript; charset=utf-8"),
    "/news-pet-prefs.js": ("news-pet-prefs.js", "text/javascript; charset=utf-8"),
    "/news-pet-director.js": ("news-pet-director.js", "text/javascript; charset=utf-8"),
    "/news-pet-status.js": ("news-pet-status.js", "text/javascript; charset=utf-8"),
    "/news-naidragon.js": ("news-naidragon.js", "text/javascript; charset=utf-8"),
    "/news-tabbycat.js": ("news-tabbycat.js", "text/javascript; charset=utf-8"),
    "/studio-mascot.js": ("studio-mascot.js", "text/javascript; charset=utf-8"),
    "/": ("studio-preview.html", "text/html; charset=utf-8"),
    "/studio-preview.html": ("studio-preview.html", "text/html; charset=utf-8"),
    "/studio-preview.css": ("studio-preview.css", "text/css; charset=utf-8"),
    "/studio-preview.js": ("studio-preview.js", "text/javascript; charset=utf-8"),
    "/studio-data.js": ("studio-data.js", "text/javascript; charset=utf-8"),
    "/workspace.css": ("workspace.css", "text/css; charset=utf-8"),
    "/task-center.js": ("task-center.js", "text/javascript; charset=utf-8"),
    "/agents.js": ("agents.js", "text/javascript; charset=utf-8"),
    "/execution.js": ("execution.js", "text/javascript; charset=utf-8"),
}


class PreviewHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self._serve(include_body=True)

    def do_HEAD(self):
        self._serve(include_body=False)

    def _serve(self, *, include_body):
        if self.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        path = self.path
        embedded = False
        event_id = None
        if path.startswith("/hot/story/"):
            path, _, query = path.partition("?")
            try:
                events = json.loads((ROOT / "hot-story-data.json").read_bytes())["events"]
            except (OSError, ValueError, KeyError):
                self.send_error(503, "Hot story snapshot unavailable")
                return
            if path.removeprefix("/hot/story/") in events:
                event_id = path.removeprefix("/hot/story/")
                path = "/hot"
                embedded = query == "embedded=1"
        elif path in ("/hot?embedded=1", "/news?embedded=1", "/news?embedded=1&view=hot"):
            path = "/news"
            embedded = True
        resource = RESOURCES.get(path)
        if resource is None:
            self.send_error(404)
            return
        filename, content_type = resource
        try:
            content = (ROOT / filename).read_bytes()
        except OSError:
            self.send_error(503, "Preview resource unavailable")
            return
        if filename == "hot.html":
            marker = b'<html'
            if embedded:
                marker += b' data-hot-embedded'
            if event_id is not None:
                marker += b' data-hot-event="' + escape(event_id).encode('utf-8') + b'"'
            content = content.replace(b'<html ', marker + b' ', 1)
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        # This policy applies only to the isolated preview, never the product gateway.
        data_policy = "img-src 'self' https:; connect-src 'self';" if filename == "hot.html" else "connect-src 'none';"
        frames = "'none'"
        if filename == "studio-preview.html":
            port = self.server.server_port
            host = "localhost" if self.headers.get("Host") == f"localhost:{port}" else "127.0.0.1"
            origin = f"http://{host}:{port}"
            frames = f"{origin}/news {origin}/hot {origin}/hot/story/"
        ancestors = "'self'" if embedded else "'none'"
        self.send_header("Content-Security-Policy", (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            f"{data_policy} frame-src {frames}; object-src 'none'; "
            f"base-uri 'none'; frame-ancestors {ancestors}; form-action 'none'"
        ))
        self.end_headers()
        if include_body:
            self.wfile.write(content)

    def log_message(self, _format, *_args):
        # Do not copy user-supplied URL paths or query strings into logs.
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8769)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), PreviewHandler) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        print(f"Studio preview: {base}/\nHot news preview: {base}/hot\n"
              "Use preview_workbench.py for the integrated /studio page.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
