"""Fixed owner calls for project progress; no arbitrary browser-selected RPC."""

from ipaddress import IPv4Address
from pathlib import Path
import re
import uuid
from urllib.parse import urlsplit

from control_everything.integrations.workbench_runtime import WorkbenchUnavailable, read_json, safe_path


class WorkbenchProgressAdapter:
    def __init__(self, runtime):
        self.runtime = runtime

    @property
    def available(self):
        return self.runtime.ready

    def prepare_scope(self, directory, worktree_id=None, *, by_directory=False, cancel_event=None):
        scope, _ = self._scope_and_tree(directory, worktree_id, by_directory, cancel_event)
        return scope

    def _scope_and_tree(self, directory, worktree_id, by_directory, cancel_event=None):
        if cancel_event is not None and cancel_event.is_set():
            raise WorkbenchUnavailable('runtime_request_cancelled')
        path = safe_path(directory)
        roots = tuple(safe_path(root) for root in self.runtime.config.allowed_workspace_roots)
        if not path.is_dir() or not any(path == root or path.is_relative_to(root) for root in roots):
            raise WorkbenchUnavailable('project_directory_not_allowed')
        repos = self.runtime._rpc('repo.list', {}, cancel_event=cancel_event)['repos']
        if cancel_event is not None and cancel_event.is_set():
            raise WorkbenchUnavailable('runtime_request_cancelled')
        matches = [row for row in repos if row.get('path') and Path(row['path']).resolve() == path]
        if len(matches) != 1:
            raise WorkbenchUnavailable('project_directory_mismatch')
        repo = matches[0]
        worktrees = self.runtime._rpc('worktree.list', {'repo': 'id:' + repo['id']}, cancel_event=cancel_event)['worktrees']
        if by_directory:
            selected = [row for row in worktrees if Path(row['path']).resolve() == path]
        else:
            selected = [row for row in worktrees if row['id'] == worktree_id]
        if len(selected) != 1:
            raise WorkbenchUnavailable('project_directory_mismatch')
        worktree = selected[0]
        cwd = safe_path(worktree['path'])
        if by_directory and cwd != path:
            raise WorkbenchUnavailable('project_directory_mismatch')
        installation = read_json(self.runtime.config.data_root / 'state/host-installation.json', 4096)['installationId']
        environment = str(uuid.uuid5(uuid.NAMESPACE_URL, 'control-everything:workbench:' + str(uuid.UUID(installation))))
        return {'runtimeId': self.runtime.status()['runtimeId'], 'environmentId': environment,
                'repoId': repo['id'], 'worktreeId': worktree['id'], 'cwd': str(path if by_directory else cwd)}, worktree

    def candidate_base(self, directory):
        scope, tree = self._scope_and_tree(directory, None, True)
        head = tree.get('head')
        if not isinstance(head, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', head):
            raise WorkbenchUnavailable('candidate_base_unavailable')
        return {**scope, 'head': head}

    def create_candidate_tree(self, directory, base, slot, key):
        current = self.prepare_scope(directory, by_directory=True)
        if (slot not in ('A', 'B') or not re.fullmatch(r'[0-9a-f]{32}', key)
                or any(current[field] != base.get(field) for field in current)):
            raise WorkbenchUnavailable('candidate_base_changed')
        name = f'candidate-{slot.lower()}-{key}'
        params = {'repo': 'id:' + base['repoId'], 'repoHostId': 'local', 'name': name,
                  'baseBranch': base['head'], 'branchNameOverride': name, 'clientMutationId': key,
                  'activate': False, 'runHooks': False, 'setupDecision': 'skip'}
        result = self.runtime._rpc('worktree.create', params)
        tree_id = result['worktree']['id']
        scope, tree = self._scope_and_tree(directory, tree_id, False)
        if (tree_id == base['worktreeId'] or scope['cwd'] == base['cwd'] or tree.get('head') != base['head']
                or any(scope[field] != base[field] for field in ('repoId', 'environmentId', 'runtimeId'))):
            raise WorkbenchUnavailable('candidate_base_changed')
        return scope

    def candidate_pages(self, directory, scope, *, studio_origin):
        live = self.prepare_scope(directory, scope['worktreeId'])
        if any(live[field] != scope.get(field) for field in live):
            raise WorkbenchUnavailable('candidate_binding_changed')
        scan = self.runtime._rpc('workspacePorts.scanHost', {'worktree': 'id:' + scope['worktreeId']})
        if scan.get('executionHostId') != 'local' or scan.get('unavailableReason'):
            raise WorkbenchUnavailable('candidate_preview_unavailable')
        exclude_port = urlsplit(studio_origin).port
        pages = {}
        for row in scan['ports']:
            owner = row.get('owner') or {}
            port = row.get('port')
            if (row.get('kind') != 'workspace' or owner.get('worktreeId') != scope['worktreeId']
                    or owner.get('repoId') != scope['repoId'] or type(port) is not int
                    or not 0 < port <= 65535 or port == exclude_port):
                continue
            # The generic port view collapses IPv4 and IPv6 wildcards to "localhost".
            # Pin the address family so another worktree's listener cannot win DNS resolution.
            host = {'127.0.0.1': '127.0.0.1', str(IPv4Address(0)): '127.0.0.1',
                    '::1': '::1', '::': '::1'}.get(row.get('bindHost'))
            if host is None:
                continue
            protocol = 'https' if row.get('protocol') == 'https' else 'http'
            address = '[::1]' if host == '::1' else host
            origin = f'{protocol}://{address}:{port}'
            if origin in pages:
                continue
            probe = self.runtime._rpc('workspacePorts.probePage', {
                'host': host, 'port': port, 'protocol': protocol, 'embeddingOrigin': studio_origin})
            if probe.get('kind') == 'page':
                pages[origin] = {'port': port, 'origin': origin, 'title': probe.get('title'),
                                 'embeddingRestricted': probe.get('embeddingRestricted') is True}
        return list(pages.values())

    def create_candidate(self, params):
        return self.runtime._rpc('platform.candidateChat.create', params, timeout=25)

    def observe_candidate(self, identity):
        return self.runtime._rpc('platform.candidateChat.observe', identity, timeout=5)

    def send_candidate_feedback(self, params):
        return self.runtime._rpc('platform.candidateChat.send', params, timeout=25)

    def candidate_feedback_receipt(self, params):
        return self.runtime._rpc('platform.candidateChat.receipt', params, timeout=5)

    def create(self, params, *, cancel_event=None):
        if cancel_event is not None and cancel_event.is_set():
            raise WorkbenchUnavailable('runtime_request_cancelled')
        return self.runtime._rpc('platform.taskProgress.create', params, timeout=25, cancel_event=cancel_event)

    def resume(self, params):
        return self.runtime._rpc('platform.taskProgress.resume', params, timeout=25)

    def stop(self, binding):
        return self.runtime._rpc('platform.taskProgress.stop', {'contractVersion': 1, 'expectedBinding': binding},
                                 timeout=25)

    def observe(self, binding, *, timeout=.75, cancel_event=None):
        return self.runtime._rpc('platform.taskProgress.observe', {'contractVersion': 1, 'expectedBinding': binding},
                                 timeout=min(.75, timeout), cancel_event=cancel_event)

    def discover_binding(self, query):
        return self.runtime._rpc('platform.taskProgress.observe', {'contractVersion': 1, 'bindingQuery': query}, timeout=.75)

    def send(self, params, request_id):
        return self.runtime._rpc('platform.taskProgress.send', params, timeout=25,
                                 orchestration_request_id=request_id)

    def read_receipt(self, request_id, params, binding, *, timeout=.75, cancel_event=None):
        return self.runtime._rpc('platform.taskProgress.receipt', {'contractVersion': 1, 'requestId': request_id,
                                 'expectedSendParams': params, 'expectedBinding': binding},
                                 timeout=min(.75, timeout), cancel_event=cancel_event)
