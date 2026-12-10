"""Installed desktop assembly: one local server, one owned runtime, one connector."""

import argparse
from dataclasses import replace
from pathlib import Path
import re
import subprocess
import threading
import webbrowser
from urllib.parse import urlsplit

from control_everything.http.gateway import build_profile_server
from control_everything.http.workbench import WorkbenchAssets
from control_everything.installation import manifest
from control_everything.integrations.remote_connector import ConnectorConfig, ConnectorStore, RemoteConnector, ConnectorError, InitialServerConfig
from control_everything.integrations.remote_account import RemoteAccount
from control_everything.workspace.automation_remote_inbox import RemoteAutomationInbox
from control_everything.workspace.automation_identity_inbox import AutomationIdentityInbox
from control_everything.workspace.automation_identity_receipts import AutomationIdentityReceipts
from control_everything.integrations.workbench_runtime import RuntimeConfig, WorkbenchRuntime, WorkbenchUnavailable, safe_path


class Desktop:
    identity_receipts = None

    def __init__(self, server, runtime, connector=None, account=None, server_setup=None, *, window_host=None, identity_inbox=None, identity_receipts=None):
        self.server, self.runtime, self.connector = server, runtime, connector
        self.server_setup = server_setup
        self.window_host = window_host
        self.configuration_lock = threading.RLock()
        self.configuration_changed = False
        self._stop = threading.Event()
        self._worker = None
        self.restart_required = False
        self.identity_inbox = identity_inbox
        self.identity_receipts = identity_receipts
        server.attach_workbench_runtime(runtime)
        server.remote_connector = connector
        service = server.automation_consumer_service
        if service is not None and connector is not None:
            service.consumer.current_binding = connector.current_binding
            service.consumer.on_wait = connector.publish_waiting_card
            connector.on_mailbox = service.wake
        server.desktop_account = account
        server.desktop = self
        server.refresh_workspace_roots = self.refresh_workspace_roots

    def refresh_workspace_roots(self):
        roots = []
        repository_paths = []
        for project in self.server.workspace.registered_projects():
            if project.get('archived') or project.get('binding_available') is False:
                continue
            for directory in project.get('directories', []):
                if directory.get('id') == 'main':
                    path = safe_path(directory['path'])
                    if path.is_dir():
                        roots.append(path)
                else:
                    # The overview validates each binding when it opens that repository.
                    repository_paths.append(Path(directory['path']))
        self.runtime.config = replace(self.runtime.config, allowed_workspace_roots=tuple(roots),
                                      bound_repository_paths=tuple(repository_paths))

    def configure_runtime(self):
        access = self.connector.remote_access if self.connector else None
        if self.connector is not None and access is None and self.runtime.ready:
            status = self.connector.status()
            if status.get('state') == 'offline' and status.get('code') == 'remote_network_unavailable':
                # A transient transport failure does not change the running runtime's binding.
                return True
        identity = self.connector.health_identity if access else None
        config = replace(self.runtime.config, public_origin=access.public_origin if access else None,
                         device_proof=access.proxy_secret if access else None,
                         remote_device_id=identity['device_id'] if identity else None,
                         remote_generation=identity['generation'] if identity else None,
                         platform_installation_id=identity['platform_installation_id'] if identity else None)
        if config == self.runtime.config:
            return True
        if self.runtime.ready:
            # A managed stop may retire the manager before reporting daemon busy.
            # Save the new binding for the next launch without probing live work.
            self.restart_required = True
            return False
        self.runtime.config = config
        return True

    def start(self):
        if self.connector:
            try:
                self.connector.prepare_access()
            except (ConnectorError, OSError, ValueError):
                # Local work and explicit recovery remain available without a tunnel.
                pass
        self.configure_runtime()
        self.runtime.start(self.server.local_origin)
        if self.connector:
            try:
                self.connector.resume_revocation_cleanup()
            except ConnectorError:
                pass
            self._worker = threading.Thread(target=self._run, name='desktop-remote', daemon=True)
            self._worker.start()

    def tick(self):
        with self.configuration_lock:
            if self.configuration_changed:
                return
            self._tick()

    def _tick(self):
        if self.configuration_changed or self._stop.is_set() or not self.connector or self.restart_required:
            return
        try:
            if not self.configure_runtime():
                return
            if not self.runtime.ready:
                self.runtime.start(self.server.local_origin)
            port = urlsplit(self.runtime.websocket_origin).port
            self.connector.connect(self.server.server_address[1], port, runtime_ready=self.runtime.ready,
                                   stop_event=self._stop)
            if self.identity_receipts is not None and not self._stop.is_set():
                self.identity_receipts_result = self.identity_receipts.drain(self._stop)
            if self.identity_inbox is not None and not self._stop.is_set():
                self.identity_inbox_result = self.identity_inbox.drain(self._stop)
        except (ConnectorError, WorkbenchUnavailable, OSError, ValueError):
            # Connector owns the detailed retry/status state; never start a competing runtime.
            return

    def _run(self):
        while not self._stop.wait(2):
            self.tick()

    def serve(self, *, headless=False):
        if headless:
            self.server.serve_forever()
            return
        if self.window_host is None:
            webbrowser.open(self.server.local_origin + '/desktop')
            self.server.serve_forever()
            return
        user_data = self.server.profile.data_dir / 'desktop-window'
        server_thread = threading.Thread(target=self.server.serve_forever, name='desktop-http')
        server_thread.start()
        try:
            subprocess.run([self.window_host, str(self.server.server_port), user_data], check=True)
        finally:
            self.server.shutdown()
            server_thread.join()

    def close(self):
        self._stop.set()
        if self.server.desktop_account:
            self.server.desktop_account.close()
        if self._worker:
            self._worker.join(timeout=10)
        try:
            if self.connector:
                self.connector.close()
        finally:
            try:
                self.runtime.close()
            finally:
                self.server.server_close()
        if self._worker is not None and self._worker.is_alive():
            raise ConnectorError('remote_worker_cleanup_unverified')


def _news_runtime(root, engine_relative, files):
    """Select only browser dependencies covered by the verified product manifest."""
    indexed = {row['path']: row for row in files}
    prefix = engine_relative + '/out/'
    marker = prefix + 'orcad/.runtime-node'
    core = prefix + 'node_modules/playwright-core/'
    if not {marker, core + 'package.json', core + 'index.js'}.issubset(indexed):
        return {}
    node_hash = (root / marker).read_text(encoding='utf-8').strip()
    node = prefix + 'runtimes/node-' + node_hash + '/node.exe'
    if not re.fullmatch('[a-f0-9]{64}', node_hash) or indexed.get(node, {}).get('sha256') != node_hash:
        raise ValueError('news_runtime_node_identity')
    metadata = manifest.strict_json((root / (core + 'package.json')).read_text(encoding='utf-8'))
    if metadata.get('name') != 'playwright-core' or metadata.get('version') != '1.64.0':
        raise ValueError('news_runtime_browser_identity')
    return {'node': str(root / node), 'playwright_core': str(root / core)}


def build_desktop(product_root, data_dir=None, port=8766, *, credential_root=None):
    root = manifest.no_links(product_root).resolve()
    document = manifest.verify_payload(root)
    names = {entry['path'] for entry in document['files']}
    if 'desktop-runtime.json' not in names:
        raise ValueError('desktop_payload_missing')
    config = manifest.strict_json((root / 'desktop-runtime.json').read_text(encoding='utf-8'))
    manifest.exact(config, {'engine_root', 'build_run', 'git', 'ssh', 'keygen', 'issuer', 'hub_origin'}, 'desktop_runtime_fields')
    def path(name):
        relative = str(manifest.relative_path(config[name]))
        candidate = manifest.no_links(root / relative)
        if relative not in names and not any(item.startswith(relative + '/') for item in names):
            raise ValueError('desktop_runtime_unlisted')
        return candidate
    server = build_profile_server(data_dir, port, news_runtime=_news_runtime(root, config['engine_root'], document['files']))
    try:
        runtime = WorkbenchRuntime(RuntimeConfig(path('engine_root'), path('build_run'),
                                                 server.profile.data_dir / 'workbench', path('git'), (),
                                                 inherit_host_environment=True, credential_root=credential_root))
        server.workbench_assets = WorkbenchAssets(path('engine_root') / 'out/web', path('build_run') / 'web-assets.json')
        connector = None
        setup = InitialServerConfig(server.profile.data_dir / 'remote', path('ssh'), path('keygen'))
        embedded = {'issuer': config['issuer'], 'hub_origin': config['hub_origin']}
        selected = setup.load(embedded if embedded['issuer'] or embedded['hub_origin'] else None) or embedded
        if selected['issuer'] or selected['hub_origin']:
            remote_root = server.profile.data_dir / 'remote'
            if selected.get('storage') == 'isolated':
                remote_root = remote_root / 'self-hosted'
            elif selected.get('storage', '').startswith('generation-'):
                remote_root = remote_root / selected['storage']
            connector = RemoteConnector(ConnectorConfig(selected['issuer'], selected['hub_origin'], path('ssh'), path('keygen')),
                                        ConnectorStore(remote_root), on_revoked=runtime.revoke_remote_devices,
                                        mailbox_sink=RemoteAutomationInbox(server.workspace.store))
        account = RemoteAccount(connector.peer, connector.store) if connector else None
        editable = not embedded['issuer'] and not embedded['hub_origin'] and selected.get('storage') != 'legacy'
        window_host = manifest.no_links(root / manifest.DESKTOP_WINDOW_EXE) if manifest.DESKTOP_WINDOW_EXE in names else None
        identity_inbox = (AutomationIdentityInbox(server.workspace.store,
            server.workspace.identity_service(connector.current_binding), connector.current_binding)
            if connector is not None and server.workspace is not None else None)
        identity_receipts = (AutomationIdentityReceipts(server.workspace.store,
            server.workspace.identity_service(connector.current_binding), connector)
            if connector is not None and server.workspace is not None else None)
        return Desktop(server, runtime, connector, account, setup if editable else None,
                       window_host=window_host, identity_inbox=identity_inbox, identity_receipts=identity_receipts)
    except Exception:
        server.server_close()
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--product-root', type=Path, required=True)
    parser.add_argument('--data-dir', type=Path)
    parser.add_argument('--credential-root', type=Path)
    parser.add_argument('--sandbox-lock-root', type=Path)
    parser.add_argument('--installed-data-dir', help=argparse.SUPPRESS)
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--headless', action='store_true')
    args = parser.parse_args(argv)
    if args.installed_data_dir is not None and args.installed_data_dir != '_':
        from control_everything.installation.desktop_settings import decode_data_directory
        product = manifest.no_links(args.product_root).resolve()
        if product.parent.name != 'versions':
            raise ValueError('installed_data_directory_requires_installation')
        selected = decode_data_directory(product.parent.parent, args.installed_data_dir)
        if args.data_dir is None:
            args.data_dir = selected
    if args.sandbox_lock_root is not None:
        from control_everything.platform.windows_acl import configure_desktop_lock_root
        configure_desktop_lock_root(args.sandbox_lock_root)
    options = {'credential_root': args.credential_root} if args.credential_root is not None else {}
    desktop = build_desktop(args.product_root, args.data_dir, args.port, **options)
    try:
        desktop.start()
        print(f'本机电脑绑定：{desktop.server.local_origin}/desktop', flush=True)
        desktop.serve(headless=args.headless)
    except KeyboardInterrupt:
        pass
    finally:
        desktop.close()


if __name__ == '__main__':
    main()
