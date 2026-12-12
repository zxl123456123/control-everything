"""Verify candidate preview ownership, local access and the identified frame."""

from ipaddress import IPv4Address
from email.message import Message
import re
from unittest import TestCase
from unittest.mock import Mock
from urllib.parse import urlencode, urlsplit

from control_everything.http import task_candidate_routes as routes
from control_everything.integrations.workbench_progress import WorkbenchProgressAdapter
from control_everything.integrations.workbench_runtime import WorkbenchUnavailable


TASK = '55a56677-fbcc-4a36-9046-bf7f61f048f7'
STUDIO = 'http://127.0.0.1:8769'
SCOPE = {'runtimeId': 'run', 'environmentId': 'env', 'worktreeId': 'tree-B', 'repoId': 'repo', 'cwd': 'candidate-B'}


class CandidatePreviewTests(TestCase):
    def test_only_probes_the_candidate_page_on_its_host(self):
        adapter = WorkbenchProgressAdapter(Mock())
        adapter.prepare_scope = Mock(return_value=SCOPE)
        def port(number, tree, host='127.0.0.1'):
            return {'kind': 'workspace', 'owner': {'worktreeId': tree, 'repoId': 'repo'}, 'port': number,
                    'bindHost': host, 'connectHost': 'localhost', 'protocol': 'http'}
        adapter.runtime._rpc.side_effect = [
            {'executionHostId': 'local', 'ports': [port(8010, 'tree-A'), port(8769, 'tree-B'),
                                                   port(8020, 'tree-B', 'example.com'), port(8030, 'tree-A', str(IPv4Address(0))),
                                                   port(8030, 'tree-B', '::'), port(8030, 'tree-B', '::1')]},
            {'kind': 'page', 'title': 'Headlines', 'embeddingRestricted': True},
        ]
        self.assertEqual(adapter.candidate_pages('repo', SCOPE, studio_origin=STUDIO),
                         [{'port': 8030, 'origin': 'http://[::1]:8030', 'title': 'Headlines', 'embeddingRestricted': True}])
        self.assertEqual(adapter.runtime._rpc.call_count, 2)
        adapter.runtime._rpc.assert_called_with('workspacePorts.probePage',
                                                {'host': '::1', 'port': 8030, 'protocol': 'http', 'embeddingOrigin': STUDIO})

    def test_unknown_host_refuses_discovery(self):
        adapter = WorkbenchProgressAdapter(Mock())
        adapter.prepare_scope = Mock(return_value=SCOPE)
        adapter.runtime._rpc.return_value = {'executionHostId': 'ssh:other', 'ports': []}
        with self.assertRaises(WorkbenchUnavailable):
            adapter.candidate_pages('repo', SCOPE, studio_origin=STUDIO)

    def test_window_keeps_slot_and_escapes_title(self):
        handler = Mock()
        handler.server.local_origin = 'http://127.0.0.1:8769'
        page = {'origin': 'http://127.0.0.1:8030', 'title': 'Headlines', 'port': 8030}
        path = urlsplit('/candidate-preview/' + TASK + '/B')
        routes._preview(handler, path, '<sample>', 'B', [page])
        args, kwargs = handler.reply.call_args
        html = args[1].decode()
        self.assertIn('方案 B · &lt;sample&gt;', html)
        self.assertIn('src="http://127.0.0.1:8030"', html)
        self.assertIn('frame-src http://127.0.0.1:8030;', kwargs['csp'])
        routes._preview(handler, path, 'Test', 'B', [{**page, 'embeddingRestricted': True}])
        restricted = handler.reply.call_args.args[1].decode()
        self.assertIn('此页面禁止嵌入', restricted)
        self.assertNotIn('src="http://127.0.0.1:8030"', restricted)

    def test_service_menu_distinguishes_origins_and_rechecks_selected_service(self):
        handler = Mock()
        handler.server.local_origin = STUDIO
        path = '/candidate-preview/' + TASK + '/B'
        v4, v6 = [{'origin': f'http://{host}:8030', 'title': 'News', 'port': 8030}
                  for host in ('127.0.0.1', '[::1]')]

        def render(query, pages):
            routes._preview(handler, urlsplit(path + query), 'News', 'B', pages)
            return handler.reply.call_args.args[1].decode()

        for query in ('', '?port=8030'):
            menu = render(query, [v4, v6])
            links = re.findall(r'<li><a href="([^"]+)">', menu)
            self.assertEqual(links, ['?' + urlencode({'service': page['origin']}) for page in (v4, v6)])
            self.assertNotRegex(menu, r'<iframe\b[^>]*\bsrc=')
        self.assertIn(f'src="{v4["origin"]}"', render(links[0], [v4, v6]))
        external = render(links[1], [v4, v6])
        self.assertIn(f'href="{v6["origin"]}"', external)
        self.assertIn('IPv6 地址', external)
        self.assertNotIn(f'src="{v6["origin"]}"', external)
        self.assertIn("frame-src 'none';", handler.reply.call_args.kwargs['csp'])
        stale = render(links[1], [v4])
        self.assertNotIn(v6['origin'], stale)
        self.assertNotIn(f'src="{v4["origin"]}"', stale)
        self.assertIn(f'src="{v4["origin"]}"', render('?port=8030', [v4]))

    def test_preview_status_offers_a_route_for_external_only_services(self):
        handler = Mock()
        handler.server.local_origin = STUDIO
        handler.client_address = ('127.0.0.1', 12345)
        handler.headers = Message()
        handler.headers['Host'] = urlsplit(STUDIO).netloc
        service = handler.server.workspace.task_candidates
        service.preview_target.return_value = ('News', 'repo', SCOPE)
        page = {'origin': 'http://127.0.0.1:8030', 'port': 8030, 'title': 'News'}
        restricted = {**page, 'embeddingRestricted': True}
        for pages, ready, external in (([], False, False), ([restricted], False, True), ([page], True, False)):
            service.adapter.candidate_pages.return_value = pages
            self.assertTrue(routes.handle(handler, urlsplit('/api/workspace/tasks/' + TASK + '/candidates/B/preview-status')))
            handler.reply.assert_called_with(200, {'ready': ready, 'externalOnly': external})
            service.adapter.candidate_pages.assert_called_with('repo', SCOPE, studio_origin=STUDIO)

    def test_proxied_preview_is_denied_before_reading_the_task(self):
        handler = Mock()
        handler.server.local_origin = 'http://127.0.0.1:8769'
        handler.client_address = ('192.0.2.1', 54321)
        self.assertTrue(routes.handle(handler, urlsplit('/candidate-preview/' + TASK + '/A')))
        handler.reject.assert_called_once_with(403, 'local_control_required')
        handler.server.workspace.task_candidates.preview_target.assert_not_called()
