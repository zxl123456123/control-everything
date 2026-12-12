"""Build command contracts against a temporary asset-only source tree."""

import ast
from contextlib import nullcontext
import hashlib
import json
import importlib.util
import io
from email.message import Message
from importlib.machinery import PathFinder
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import tomllib
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from packaging.version import Version
from setuptools import Distribution
from setuptools.command.editable_wheel import editable_wheel

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("build_assets", ROOT / "tools/packaging/build_assets.py")
assets = importlib.util.module_from_spec(spec)
spec.loader.exec_module(assets)


class PackagingTests(TestCase):
    def test_admin_marker_is_scoped_and_preserves_the_real_document_body(self):
        from control_everything.http.workbench import handle_get
        handler = SimpleNamespace(server=SimpleNamespace(origin="http://127.0.0.1:1"),
                                  headers=Message(), reply=Mock(), reject=Mock())
        self.assertTrue(handle_get(handler, urlsplit('/workspace-admin')))
        body = handler.reply.call_args.args[1]
        self.assertEqual(body.count(b'data-integration-admin="true"'), 1)
        self.assertRegex(body, br'<body\b[^>]*class="ce-workspace-management"')
        handler.reply.reset_mock()
        self.assertTrue(handle_get(handler, urlsplit('/studio-shell')))
        self.assertNotIn(b'data-integration-admin="true"', handler.reply.call_args.args[1])
        handler.reject.assert_not_called()

    def test_asset_set_matches_http_allowlist_and_sdist(self):
        tree = ast.parse((ROOT / "src/control_everything/http/gateway.py").read_text(encoding="utf-8"))
        declarations = [node for node in ast.walk(tree) if isinstance(node, ast.Assign)
                        and any(isinstance(target, ast.Name) and target.id == "static" for target in node.targets)]
        self.assertEqual(len(declarations), 1)
        value = declarations[0].value
        if isinstance(value, ast.Name):
            value = next(node.value for node in tree.body if isinstance(node, ast.Assign)
                         and any(isinstance(target, ast.Name) and target.id == value.id for target in node.targets))
        http = ast.literal_eval(value)
        workbench = ast.parse((ROOT / "src/control_everything/http/workbench.py").read_text(encoding="utf-8"))
        studio = next(node for node in workbench.body if isinstance(node, ast.Assign)
                      and any(isinstance(target, ast.Name) and target.id == "STUDIO_RESOURCES" for target in node.targets))
        studio_paths = {"workspace/" + value[0] for value in ast.literal_eval(studio.value).values()}
        from control_everything.http.news_reader import ASSETS as reader_assets
        reader_paths = {'workspace/' + value[0] for value in reader_assets.values()}
        # Browser workers are packaged for the server, but never served as public assets.
        worker_paths = {'workspace/news-browser.js', 'workspace/news-public-embed.js'}
        # Central account assets are served by Caddy, while /desktop is a local guarded document.
        edge = (ROOT / 'docs/examples/integrations/workbench-remote.Caddyfile.example').read_text(encoding='utf-8')
        self.assertIn('@account path /remote /remote/ /remote/remote-account.js /remote/remote-account.css', edge)
        self.assertIn('rewrite /remote /remote/remote-account.html', edge)
        self.assertIn('uri strip_prefix /remote', edge)
        central_paths = {'workspace/remote-account.html', 'workspace/remote-account.js', 'workspace/remote-account.css',
                         'workspace/account-device.js', 'workspace/ui-theme.js'}
        self.assertIn('(WEB / "workspace/desktop.html").read_bytes()',
                      (ROOT / 'src/control_everything/http/gateway.py').read_text(encoding='utf-8'))
        self.assertEqual(set(assets.WEB_ASSETS), {value[0] for value in http.values()} | studio_paths | reader_paths
                         | worker_paths | central_paths | {'workspace/desktop.html', 'workspace/task-candidate-preview.html'})
        self.assertEqual(len(assets.WEB_ASSETS), len(set(assets.WEB_ASSETS)))
        manifest = (ROOT / "MANIFEST.in").read_text(encoding="utf-8").splitlines()
        included = {name for line in manifest if line.startswith("include web/") for name in line.split()[1:]}
        themes = {
            "web/workspace/identity-theme/control-everything/login/theme.properties",
            "web/workspace/identity-theme/control-everything/login/resources/css/studio.css",
            "web/workspace/identity-theme/control-everything/login/messages/messages_zh_Hans.properties",
        }
        self.assertEqual(included, {"web/" + relative for relative in assets.WEB_ASSETS} | themes)
        self.assertFalse(any("identity-theme" in name for name in assets.WEB_ASSETS))
        self.assertIn("/remote/account-device.js", edge)
        self.assertIn("/remote/ui-theme.js", edge)
        account_paths = edge.split("@account path ", 1)[1].splitlines()[0].split()
        self.assertEqual(set(account_paths), {'/remote', '/remote/', '/remote/remote-account.js',
                                             '/remote/remote-account.css', '/remote/account-device.js',
                                             '/remote/ui-theme.js'})
        self.assertEqual(len(account_paths), 6)
        self.assertNotIn("/remote/*", edge.split("@account path", 1)[1].splitlines()[0])
        self.assertIn("prune web/workbench-engine", manifest)

    def test_ui_resources_keep_precise_hosts_and_preview_rejects_aliases(self):
        def mapping(relative, name):
            tree = ast.parse((ROOT / relative).read_text(encoding='utf-8'))
            return next(ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign)
                        and any(isinstance(target, ast.Name) and target.id == name for target in node.targets))
        gateway = mapping('src/control_everything/http/gateway.py', 'WEB_ASSETS')
        studio = mapping('src/control_everything/http/workbench.py', 'STUDIO_RESOURCES')
        creator = mapping('src/control_everything/http/creator.py', 'RESOURCES')
        news = mapping('src/control_everything/http/news_reader.py', 'ASSETS')
        self.assertEqual(gateway['/ui-theme.js'], ('workspace/ui-theme.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(gateway['/ui-dialog.js'], ('workspace/ui-dialog.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(studio['/studio-shell.js'], ('studio-shell.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(creator['/ui-theme.js'], ('ui-theme.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(studio['/studio-pet-settings.js'], ('studio-pet-settings.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(studio['/studio-members-admin.js'], ('studio-members-admin.js', 'text/javascript; charset=utf-8'))
        self.assertEqual(studio['/studio-mascot.js'], ('studio-mascot.js', 'text/javascript; charset=utf-8'))
        helpers = {'/ui-theme.js', '/ui-dialog.js', '/studio-shell.js', '/studio-pet-settings.js', '/studio-members-admin.js', '/studio-mascot.js'}
        self.assertEqual(helpers & creator.keys(), {'/ui-theme.js'})
        self.assertFalse(helpers & news.keys())
        from tools.scripts.preview_studio import PreviewHandler, RESOURCES
        self.assertTrue(helpers <= RESOURCES.keys())
        for url in (*helpers, '/ui-theme.js?x=1', '/remote/ui-theme.js', '/ui-theme.js/extra',
                    '/%75i-theme.js', '/../ui-theme.js'):
            handler = PreviewHandler.__new__(PreviewHandler)
            handler.path, handler.wfile = url, io.BytesIO()
            handler.send_response, handler.send_header = Mock(), Mock()
            handler.end_headers, handler.send_error = Mock(), Mock()
            handler._serve(include_body=True)
            if url in helpers:
                handler.send_response.assert_called_once_with(200)
                self.assertEqual(handler.wfile.getvalue(), (ROOT / 'web/workspace' / url[1:]).read_bytes())
            else:
                handler.send_error.assert_called_once_with(404)
                self.assertEqual(handler.wfile.getvalue(), b'')

    def test_hot_page_and_its_resources_match_in_preview_and_product(self):
        from control_everything.http.news_reader import handle_get
        from tools.scripts.preview_studio import RESOURCES
        routes = {
            '/news': ('hot.html', 'text/html'),
            '/hot-story-data.json': ('hot-story-data.json', 'application/json'),
            '/hot-story-data.js': ('hot-story-data.js', 'text/javascript'),
            '/hot-story.js': ('hot-story.js', 'text/javascript'),
            '/hot-story.css': ('hot-story.css', 'text/css'),
            '/hot.css': ('hot.css', 'text/css'),
            '/hot-cards.css': ('hot-cards.css', 'text/css'),
            '/hot-data.js': ('hot-data.js', 'text/javascript'),
            '/hot-daily.js': ('hot-daily.js', 'text/javascript'),
            '/news-collection-progress.css': ('news-collection-progress.css', 'text/css'),
            '/hot-source-settings.js': ('hot-source-settings.js', 'text/javascript'),
            '/hot-source-settings.css': ('hot-source-settings.css', 'text/css'),
            '/news-settings.js': ('news-settings.js', 'text/javascript'),
            '/hot.js': ('hot.js', 'text/javascript'),
        }
        for url, (name, mime) in routes.items():
            with self.subTest(url=url):
                content_type = mime + '; charset=utf-8'
                self.assertEqual(RESOURCES[url], (name, content_type))
                handler = SimpleNamespace(reply=Mock(), reject=Mock())
                self.assertTrue(handle_get(handler, urlsplit(url)))
                expected = (ROOT / 'web/workspace' / name).read_bytes()
                if url == '/news':
                    self.assertNotIn(b'data-daily-hot', expected)
                    expected = expected.replace(b'<html ', b'<html data-daily-hot ', 1)
                self.assertEqual(handler.reply.call_args.args, (200, expected, content_type))

    def test_hot_story_only_serves_a_published_id_with_optional_query(self):
        from control_everything.http.news_reader import handle_get
        path = '/hot/story/840b7bfa-805e-41d3-b87e-0ba20fb08d69'
        handler = SimpleNamespace(reply=Mock(), reject=Mock())
        events = json.loads((ROOT / 'web/workspace/hot-story-data.json').read_bytes())['events']
        for story_id in events:
            with self.subTest(story_id=story_id):
                self.assertTrue(handle_get(handler, urlsplit('/hot/story/' + story_id + '?tab=timeline')))
                self.assertEqual(handler.reply.call_args.args[0], 200)
        for unknown in ('/hot/story/', '/hot/story/00000000-0000-0000-0000-000000000000',
                        path + '/extra', '/hot/story/%2e%2e'):
            self.assertFalse(handle_get(handler, urlsplit(unknown)))

    def test_workbench_export_uses_pinned_outputs_and_excludes_build_metadata(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            unit, run = root / "engine", root / "run"
            run.mkdir()
            files = {"out/web/web-index.html": b"<html></html>", "out/web/assets/app.js": b"void 0;",
                     "out/web/.vite/manifest.json": b"{}", "out/web/assets/app.js.map": b"{}",
                     "out/orcad/orcad.js": b"not a web asset"}
            rows = []
            for name, data in files.items():
                path = unit / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
                rows.append({"path": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
            (run / "output-manifest.json").write_text(json.dumps({"schema": 1, "files": rows}), encoding="utf-8")
            manifest = assets.export_workbench_assets(unit, run)
            published = json.loads(manifest.read_text(encoding="utf-8"))["files"]
            self.assertEqual({row["path"] for row in published}, {"web-index.html", "assets/app.js"})
            (unit / "out/web/assets/app.js").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "workbench_artifact_changed"):
                assets.export_workbench_assets(unit, run)

    def test_metadata_has_one_runtime_dependency_and_version_source(self):
        self.assert_metadata(ROOT)

    def assert_metadata(self, root):
        metadata = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(metadata["project"]["name"], "control-everything")
        version = metadata["project"]["version"]
        self.assertEqual(str(Version(version)), version)
        self.assertEqual(metadata["project"]["dynamic"], ["dependencies"])
        setuptools = metadata["tool"]["setuptools"]
        self.assertEqual(set(setuptools["dynamic"]), {"dependencies"})
        self.assertEqual(setuptools["dynamic"]["dependencies"], {"file": ["requirements.txt"]})
        self.assertEqual(setuptools["package-dir"], {"": "src"})
        self.assertEqual(setuptools["packages"]["find"], {"where": ["src"], "include": ["control_everything*"]})
        self.assertNotIn("cmdclass", setuptools)
        distribution = Distribution()
        distribution.parse_config_files([str(root / "pyproject.toml")])
        self.assertEqual(distribution.get_version(), version)

    def test_metadata_accepts_version_bumps_and_rejects_invalid_or_duplicate_sources(self):
        source = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        current = tomllib.loads(source)["project"]["version"]
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "src/control_everything").mkdir(parents=True)
            (root / "src/control_everything/__init__.py").touch()
            for name in ("README.md", "LICENSE", "requirements.txt"):
                (root / name).write_bytes((ROOT / name).read_bytes())
            for version, dynamic, error in (("0.1.0a19", '["dependencies"]', None),
                                            ("0.1.0a20", '["dependencies"]', None),
                                            ("invalid", '["dependencies"]', ValueError),
                                            ("0.1.0a20", '["dependencies", "version"]', AssertionError)):
                text = source.replace(f'version = "{current}"', f'version = "{version}"', 1)
                text = text.replace('dynamic = ["dependencies"]', 'dynamic = ' + dynamic, 1)
                (root / "pyproject.toml").write_text(text, encoding="utf-8")
                with self.subTest(version=version, dynamic=dynamic), \
                        (self.assertRaises(error) if error else nullcontext()):
                    self.assert_metadata(root)

    def test_setup_registers_only_the_fixed_build_helper(self):
        with patch("setuptools.setup") as setup:
            runpy.run_path(str(ROOT / "setup.py"))
        setup.assert_called_once()
        self.assertEqual(setup.call_args.args, ())
        self.assertEqual(set(setup.call_args.kwargs), {"cmdclass"})
        commands = setup.call_args.kwargs["cmdclass"]
        self.assertEqual(set(commands), {"build_py"})
        self.assertTrue(issubclass(commands["build_py"], assets.build_py))
        self.assertIn("include setup.py", (ROOT / "MANIFEST.in").read_text(encoding="utf-8").splitlines())

    def test_default_editable_avoids_old_namespace_with_simple_src_layout(self):
        metadata = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        with TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            # Preserve a former package with ignored cache directories, as in a real checkout.
            (root / "control_everything/workspace/__pycache__").mkdir(parents=True)
            package = root / "src/control_everything"
            (package / "workspace").mkdir(parents=True)
            (package / "__init__.py").touch()
            (package / "workspace/__init__.py").touch()
            source = package / "workspace/sources.py"
            source.touch()
            distribution = Distribution({"packages": ["control_everything", "control_everything.workspace"],
                                         "package_dir": metadata["tool"]["setuptools"]["package-dir"]})
            distribution.src_root = str(root)
            command = editable_wheel(distribution)
            command.ensure_finalized()
            strategy = command._select_strategy("control_everything-0.1.0a1", "py3-none-any", root / "build")
            wheel = Mock()
            strategy(wheel, [], {})
            filename, contents = wheel.writestr.call_args.args
            self.assertTrue(filename.endswith(".pth"))
            entries = contents.decode("utf-8").splitlines()
            self.assertEqual(entries, [str((root / "src").resolve())])
            # PathFinder skips earlier namespace candidates once it sees the real regular package.
            spec = PathFinder.find_spec("control_everything", [str(root), *entries])
            self.assertEqual(Path(spec.origin), package / "__init__.py")
            child = PathFinder.find_spec("control_everything.workspace", spec.submodule_search_locations)
            leaf = PathFinder.find_spec("control_everything.workspace.sources", child.submodule_search_locations)
            self.assertEqual(Path(leaf.origin), source)
            self.assertTrue((root / "control_everything/workspace/__pycache__").is_dir())

    def command(self, root):
        command = assets.BuildPy(Distribution())
        command.ensure_finalized()
        command.build_lib = str(root / "output")
        return command

    def write_assets(self, root):
        for relative in assets.WEB_ASSETS:
            path = root / "web" / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(("asset:" + relative).encode("utf-8"))

    def test_mapping_is_available_before_run_and_copies_exact_bytes(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            self.write_assets(root)
            with patch.object(assets, "__file__", str(root / "tools/packaging/build_assets.py")):
                command = self.command(root)
                mapping = command.get_output_mapping()
                self.assertEqual(len(mapping), len(assets.WEB_ASSETS))
                self.assertEqual(set(command.get_source_files()),
                                 {Path(source).relative_to(root).as_posix() for source in mapping.values()})
                self.assertEqual(set(command.get_outputs()), set(mapping))
                self.assertFalse((root / "output").exists())
                command.run()
                for destination, source in mapping.items():
                    self.assertEqual(Path(destination).read_bytes(), Path(source).read_bytes())

    def test_sdist_source_list_uses_relative_posix_names(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            self.write_assets(root)
            with patch.object(assets, "__file__", str(root / "tools/packaging/build_assets.py")):
                sources = self.command(root).get_source_files()
                self.assertEqual(set(sources), {"web/" + relative for relative in assets.WEB_ASSETS})
                self.assertTrue(all(not Path(source).is_absolute() and "\\" not in source for source in sources))

    def test_editable_does_not_copy_assets_into_source_or_build_tree(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            self.write_assets(root)
            with patch.object(assets, "__file__", str(root / "tools/packaging/build_assets.py")):
                command = self.command(root)
                command.editable_mode = True
                self.assertEqual(len(command.get_output_mapping()), len(assets.WEB_ASSETS))
                command.run()
                self.assertFalse((root / "output").exists())
                self.assertFalse((root / "src").exists())

    def test_missing_linked_and_outside_assets_are_rejected(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            with patch.object(assets, "__file__", str(root / "tools/packaging/build_assets.py")):
                command = self.command(root)
                with self.assertRaisesRegex(ValueError, "missing_web_asset"):
                    command.get_output_mapping()
                self.write_assets(root)
                original = Path.is_symlink
                linked = root / "web/workspace"
                with patch.object(Path, "is_symlink", lambda path: path == linked or original(path)), \
                        self.assertRaisesRegex(ValueError, "linked_web_asset"):
                    command.get_output_mapping()
                for relative in ("../private.json", "/outside.html", "workspace/../../outside.js", "workspace/source.ts",
                                 "workspace/private.json"):
                    with patch.object(assets, "WEB_ASSETS", (relative,)), \
                            self.assertRaisesRegex(ValueError, "invalid_web_asset"):
                        command.get_output_mapping()

    def test_worker_uses_real_interpreter_and_packaged_source_without_spawning(self):
        from control_everything.workspace import news_worker
        api = object.__new__(news_worker.NewsWindowsAPI)
        api.base = Mock()
        api.base.spawn.return_value = (11, 12, 13)
        owned = SimpleNamespace(child_handles=(1, 2, 3))
        news_worker.NewsWindowsAPI.spawn(api, owned, "ai", "a" * 32)
        executable, argv, cwd, handles = api.base.spawn.call_args.args
        self.assertEqual(executable, news_worker.sys.executable)
        self.assertEqual(argv[:4], ["-I", "-B", "-X", "utf8"])
        self.assertEqual(Path(argv[4]), Path(news_worker.__file__).resolve())
        self.assertEqual(cwd, Path(news_worker.__file__).resolve().parents[2])
        self.assertEqual(handles, (1, 2, 3))
        for name in ("source.py", "remote_probe.py"):
            self.assertTrue((ROOT / "src/control_everything/sessions" / name).is_file())
