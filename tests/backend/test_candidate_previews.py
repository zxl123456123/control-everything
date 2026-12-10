"""Verify candidate preview ownership, local access and the identified frame."""

from ipaddress import IPv4Address
from unittest import TestCase
from unittest.mock import Mock
from urllib.parse import urlsplit

from control_everything.http import task_candidate_routes as routes
from control_everything.integrations.workbench_progress import WorkbenchProgressAdapter
from control_everything.integrations.workbench_runtime import WorkbenchUnavailable


TASK = '55a56677-fbcc-4a36-9046-bf7f61f048f7'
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
                                                   port(8030, 'tree-B', '::')]},
            {'kind': 'page', 'title': 'Headlines', 'embeddingRestricted': True},
        ]
        self.assertEqual(adapter.candidate_pages('repo', SCOPE, exclude_port=8769),
                         [{'port': 8030, 'origin': 'http://[::1]:8030', 'title': 'Headlines', 'embeddingRestricted': True}])
        self.assertEqual(adapter.runtime._rpc.call_count, 2)
        adapter.runtime._rpc.assert_called_with('workspacePorts.probePage',
                                                {'host': '::1', 'port': 8030, 'protocol': 'http'})

    def test_unknown_host_refuses_discovery(self):
        adapter = WorkbenchProgressAdapter(Mock())
        adapter.prepare_scope = Mock(return_value=SCOPE)
        adapter.runtime._rpc.return_value = {'executionHostId': 'ssh:other', 'ports': []}
        with self.assertRaises(WorkbenchUnavailable):
            adapter.candidate_pages('repo', SCOPE, exclude_port=8769)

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

    def test_proxied_preview_is_denied_before_reading_the_task(self):
        handler = Mock()
        handler.server.local_origin = 'http://127.0.0.1:8769'
        handler.client_address = ('192.0.2.1', 54321)
        self.assertTrue(routes.handle(handler, urlsplit('/candidate-preview/' + TASK + '/A')))
        handler.reject.assert_called_once_with(403, 'local_control_required')
        handler.server.workspace.task_candidates.preview_target.assert_not_called()
