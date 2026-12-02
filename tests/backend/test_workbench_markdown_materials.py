"""Private task material queries through the real gateway, using disposable worktrees."""

from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from control_everything.http.gateway import PanelHandler
from control_everything.http.workbench import MATERIAL_LIST, MATERIAL_READ
from control_everything.integrations import workbench_markdown_materials as materials
from control_everything.integrations.workbench_runtime import WorkbenchRuntime, WorkbenchUnavailable
from tests.backend import test_profile_http as fixtures
from tests.backend.test_project_management import project_body


def example():
    return {'schemaVersion': 1, 'tasks': [{
        'id': 'map', 'title': '文档导图', 'processKind': 'development', 'entryPath': 'README.md',
        'currentStepId': 'review-2',
        'steps': [{'id': 'review-1', 'stage': 'review', 'attempt': 1},
                  {'id': 'review-2', 'stage': 'review', 'attempt': 2, 'label': '复审'}],
        'materials': [{'id': 'design', 'role': 'design', 'stepId': 'review-1',
                       'path': 'docs/current/design.md', 'version': 'v1', 'sha256': '0' * 64},
                      {'id': 'review', 'role': 'review', 'stepId': 'review-2', 'reviewOf': 'design',
                       'verdict': 'pass', 'path': 'docs/current/review.md'}]}]}


class MaterialGatewayTests(TestCase):
    request = fixtures.ProfileHTTPTests.request

    def setUp(self):
        fixtures.ProfileHTTPTests.setUp(self)
        self.repo = self.root / 'registered'
        self.other = self.root / 'second-checkout'
        for path in (self.repo, self.other):
            (path / 'docs/current').mkdir(parents=True)
            (path / 'docs/current/design.md').write_bytes(('\ufeff# ' + path.name + '\r\n定位').encode())
        project = self.profile.store.save_project(project_body(self.repo))
        self.body = dict(project_id=project['id'], environment_id='env', runtime_id='runtime',
                         repo_id='repo', worktree_id='tree-a')
        self.trees = {'tree-a': self.repo, 'tree-b': self.other}
        self.server.local_origin = self.server.origin
        self.server.workbench_runtime = self.runtime = Mock(ready=True)
        self.runtime.inspect_material_worktree.side_effect = lambda env, runtime, repo, tree, directory: (
            self.trees[tree], 'runtime-generation')
        self.enterContext(patch.object(PanelHandler, 'client_address', ('127.0.0.1', 1234), create=True))
        self.index_file = self.repo / materials.INDEX_NAME
        self.index_file.write_text(json.dumps(example()), encoding='utf-8')

    def read_body(self):
        return {**self.body, 'task_id': 'map', 'material_id': 'design',
                'index_digest': hashlib.sha256(self.index_file.read_bytes()).hexdigest()}

    def test_two_trees_same_material_and_ignored_path_read_original(self):
        other_body = {**self.body, 'worktree_id': 'tree-b'}
        (self.repo / '.gitignore').write_text('docs/current/\n')
        self.assertEqual(self.request(MATERIAL_LIST, 'POST', other_body)[1]['reason'], 'task_index_missing')
        (self.other / materials.INDEX_NAME).write_bytes(self.index_file.read_bytes())
        for tree_id, tree in self.trees.items():
            body = {**self.body, 'worktree_id': tree_id}
            status, index = self.request(MATERIAL_LIST, 'POST', body)
            self.assertEqual((status, index['diagnostics']), (200, []))
            self.assertEqual(index['tasks'], example()['tasks'])
            raw = (tree / 'docs/current/design.md').read_bytes()
            status, result = self.request(MATERIAL_READ, 'POST', {**self.read_body(), **body})
            self.assertEqual((status, result['text'], result['sha256']), (200, raw.decode(), hashlib.sha256(raw).hexdigest()))
            self.assertEqual((result['relativePath'], result['indexDigest']), ('docs/current/design.md', index['indexDigest']))

    def test_local_origin_csrf_focus_and_proxy_rejections_precede_private_reads(self):
        for header in ({'Origin': []}, {'X-Session-CSRF': []}, {'X-Session-Client': []}, {'Host': 'foreign'},
                       {'Forwarded': 'for=127.0.0.1'}, {'X-Forwarded-Scheme': 'https'}, {'X-CE-Proxy-Token': 'proxy'},
                       {'X-CE-Device-Proof': 'remote-fixture'}):
            with self.subTest(header=header):
                status, result = self.request(MATERIAL_LIST, 'POST', self.body, headers=header)
                self.assertEqual(status, 403)
                self.assertNotIn('tasks', result)
        with patch.object(PanelHandler, 'client_address', ('192.0.2.1', 1234)):
            self.assertEqual(self.request(MATERIAL_LIST, 'POST', self.body)[0], 403)
        self.assertEqual(self.request(MATERIAL_LIST, 'GET')[0], 405)
        self.assertEqual(self.request(MATERIAL_READ, 'POST', {**self.read_body(), 'path': 'extra.md'})[0], 400)
        self.runtime.inspect_material_worktree.assert_not_called()

    def test_retired_reference_index_and_scope_change(self):
        body = self.read_body()
        (self.repo / 'docs/current/design.md').rename(self.repo / 'docs/current/moved.md')
        self.assertEqual(self.request(MATERIAL_READ, 'POST', body)[1]['reason'], 'material_missing')
        self.index_file.write_text(json.dumps({'schemaVersion': 1, 'tasks': []}))
        self.assertEqual(self.request(MATERIAL_READ, 'POST', body)[1]['reason'], 'task_index_changed')
        self.assertEqual(self.request(MATERIAL_LIST, 'POST', self.body)[1]['tasks'], [])
        self.runtime.inspect_material_worktree.side_effect = [(self.repo, 'old'), (self.repo, 'new')]
        status, result = self.request(MATERIAL_LIST, 'POST', self.body)
        self.assertEqual((status, result['reason']), (409, 'material_scope_changed'))
        self.assertNotIn('tasks', result)

    def test_invalid_and_unknown_index_and_missing_material(self):
        for raw, reason in [('{}', 'task_index_invalid'), ('{"schemaVersion":2}', 'task_index_unsupported'),
                            ('{"schemaVersion":1,"tasks":[],"tasks":[]}', 'task_index_invalid')]:
            self.index_file.write_text(raw)
            status, result = self.request(MATERIAL_LIST, 'POST', self.body)
            self.assertEqual((status, result['reason']), (422, reason))
        self.index_file.write_text(json.dumps(example()))
        self.assertEqual(self.request(MATERIAL_READ, 'POST', {**self.read_body(), 'task_id': 'unknown'})[0], 404)

    def test_duplicate_steps_reviews_cycles_and_paths_do_not_grant_reads(self):
        index = example()
        task = index['tasks'][0]
        rows = task['materials']
        rows[1]['reviewOf'] = 'review'
        for i, path in enumerate(('../other.md', 'C:/example/document.md', '.git/private.md', 'NUL.md',
                                  'doc.md:stream.md', 'dir /title.md', 'folder/../file.md', 'folder/x.txt')):
            rows.append({**rows[0], 'id': str(i), 'path': path})
        rows.extend([{**rows[0], 'id': 'orphan', 'stepId': 'missing'},
                     {**rows[0], 'id': 'depending', 'reviewOf': 'review'},
                     {**rows[0], 'id': 'dup'}, {**rows[0], 'id': 'dup'}])
        task['currentStepId'] = 'absent'
        task['steps'].extend([{'id': 'dupe', 'stage': 'plan', 'attempt': 1}] * 2)
        second = {**deepcopy(task), 'id': 'other'}
        index['tasks'].append(second)
        self.index_file.write_text(json.dumps(index))
        status, result = self.request(MATERIAL_LIST, 'POST', self.body)
        self.assertEqual(status, 200)
        self.assertEqual([row['id'] for row in result['tasks']], ['map', 'other'])
        self.assertNotIn('currentStepId', result['tasks'][0])
        self.assertEqual([row['id'] for row in result['tasks'][0]['materials']], ['design'])
        self.assertTrue(any('tasks[0].materials[1].reviewOf' in message for message in result['diagnostics']))
        self.assertEqual(self.request(MATERIAL_READ, 'POST', {**self.read_body(), 'material_id': 'review'})[0], 404)

    def test_directory_hardlink_bounds_and_file_changed_during_read(self):
        doc = self.repo / 'docs/current/design.md'
        body = self.read_body()
        doc.unlink()
        doc.mkdir()
        self.assertEqual(self.request(MATERIAL_READ, 'POST', body)[1]['reason'], 'material_forbidden')
        doc.rmdir()
        os.link(self.other / 'docs/current/design.md', doc)
        self.assertEqual(self.request(MATERIAL_READ, 'POST', body)[1]['reason'], 'material_forbidden')
        doc.unlink()
        doc.write_bytes(b'0123456789')
        with patch.object(materials, 'DOCUMENT_LIMIT', 5):
            self.assertEqual(self.request(MATERIAL_READ, 'POST', body)[0], 413)
        original = materials._read_file

        def switch_index(root, name, limit, missing):
            raw = original(root, name, limit, missing)
            if name == 'docs/current/design.md':
                self.index_file.write_text('{"schemaVersion":1,"tasks":[]}')
            return raw

        with patch.object(materials, '_read_file', side_effect=switch_index):
            status, result = self.request(MATERIAL_READ, 'POST', body)
            self.assertEqual((status, result['reason']), (409, 'task_index_changed'))


    def test_linked_parent_does_not_grant_an_indexed_file_read(self):
        docdir = self.repo / 'docs/current'
        docdir.rename(self.repo / 'docs/original')
        if os.name == 'nt':
            import _winapi
            _winapi.CreateJunction(str(self.other / 'docs/current'), str(docdir))
            self.addCleanup(docdir.rmdir)
        else:
            docdir.symlink_to(self.other / 'docs/current', target_is_directory=True)
        status, result = self.request(MATERIAL_READ, 'POST', self.read_body())
        self.assertEqual((status, result['reason']), (403, 'material_forbidden'))
        self.assertNotIn('text', result)


    def test_index_removed_while_confirming_runtime_scope(self):
        calls = 0

        def resolve(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.index_file.unlink()
            return self.repo, 'same-generation'

        self.runtime.inspect_material_worktree.side_effect = resolve
        status, result = self.request(MATERIAL_READ, 'POST', self.read_body())
        self.assertEqual((status, result['reason']), (409, 'task_index_changed'))
        self.assertNotIn('text', result)


class MaterialWorktreeTests(TestCase):
    def test_only_owned_scoped_local_trees_inside_allowed_roots(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            registered, linked, foreign = (root / name for name in ('repo', 'linked-checkout', 'outside'))
            for path in (registered, linked, foreign):
                path.mkdir()
            manager = WorkbenchRuntime(SimpleNamespace(allowed_workspace_roots=(registered, linked)))
            manager.inspect_repo = Mock(return_value={'directory': str(registered)})
            manager._read_identity = Mock(return_value=({'runtimeId': 'run'}, {'nonce': 'generation'}, None, None))
            row = {'id': 'tree', 'repoId': 'repo', 'path': str(linked), 'hostId': 'local'}
            manager._rpc = Mock(return_value={'worktrees': [row]})

            def resolve():
                return manager.inspect_material_worktree('env', 'run', 'repo', 'tree', registered)

            self.assertEqual(resolve()[0], linked)
            manager.inspect_repo.assert_called_once_with('env', 'run', 'repo')
            manager._rpc.assert_called_once_with('worktree.list', {'repo': 'id:repo'})
            for rows in ([], [row, row], [row, {**row, 'id': 'alias'}], [{**row, 'repoId': 'other'}], [{**row, 'hostId': 'ssh:host'}],
                         [{**row, 'connectionId': 'ssh-id'}], [{**row, 'path': str(foreign)}]):
                manager._rpc.return_value = {'worktrees': rows}
                with self.subTest(rows=rows), self.assertRaises(WorkbenchUnavailable):
                    resolve()
            manager._rpc.return_value = {'worktrees': [row]}
            manager._read_identity.return_value = ({'runtimeId': 'changed'}, {'nonce': 'changed'}, None, None)
            with self.assertRaisesRegex(WorkbenchUnavailable, 'runtime_identity_mismatch'):
                resolve()
