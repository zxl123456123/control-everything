"""View immutable, task-scoped evidence through the normal authenticated task API."""
from http.client import HTTPConnection
import hashlib
import json
import threading
from unittest.mock import patch

from control_everything.http.gateway import HOST, PanelHandler, PanelServer
from control_everything.workspace.automation_consumer import AutomationConsumer
from control_everything.workspace.automation_flow import AutomationQueue
from control_everything.workspace.automation_human_decisions import apply_waiting_reply
from tests.backend import test_automation_consumer as automation
from tests.backend.test_automation_queue import AutomationQueueFixture
from tests.backend.test_verification_evidence import WRITE_EVIDENCE, rgb_png


class DeliveryEvidenceTests(AutomationQueueFixture):
    configure_verification = automation.ConsumerTests.configure_verification
    pump = automation.ConsumerTests.pump

    def setUp(self):
        super().setUp()
        self.consumer_type = AutomationConsumer
        self.queue = AutomationQueue(self.profile.store)
        self.host = automation.PlanningHost()
        server = PanelServer((HOST, 0), PanelHandler)
        server.workspace, server.profile = self.service, self.profile
        self.port = server.server_address[1]
        server.expected_host = f'127.0.0.1:{self.port}'
        server.origin = server.local_origin = f'http://{server.expected_host}'
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.shutdown)

    def get(self, path, *, status=200, headers=None):
        connection = HTTPConnection(HOST, self.port, timeout=5)
        try:
            connection.request('GET', path, headers={'X-Session-Client': 'panel'} if headers is None else headers)
            response = connection.getresponse()
            data = response.read()
            self.assertEqual(response.status, status, data[:300])
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
            self.assertEqual(response.getheader('X-Content-Type-Options'), 'nosniff')
            kind = response.getheader('Content-Type')
            return json.loads(data) if kind.startswith('application/json') else (kind, data)
        finally:
            connection.close()

    def test_repair_publishes_new_delivery_without_old_files(self):
        task = self.item['id']
        requirements = ['Menu', 'Process', 'Two computers', 'Manual inspection']
        brief = self.service.save_task_brief(task, {
            'expected_revision': 0, 'request_text': 'Check the target', 'acceptance_text': '\n'.join(requirements),
            'constraints_text': '', 'references': [], 'execution_directory_id': None})
        self.body['brief_revision'] = brief['brief']['revision']
        self.host.kind = 'feature'
        self.configure_verification("from pathlib import Path\nif Path('produce-evidence').exists():\n"
                                    + '\n'.join('    ' + line for line in WRITE_EVIDENCE.splitlines()))
        marker = self.root / 'repo/produce-evidence'
        marker.touch()
        self.service.check_verification = self.consumer.check_verification
        cards = []
        self.consumer.on_wait = cards.append
        waiting = self.pump()
        apply_waiting_reply(self.consumer, waiting['flow'], cards[-1]['body']['elements'][1]['value'], 'owner')
        first = self.pump()
        first_id = first['flow']['attention']['delivery_id']
        prefix = f'/api/workspace/agent-tasks/{task}/deliveries/'
        first_path = prefix + first_id + '/evidence'
        checks = self.get(first_path)['checks']
        self.assertEqual([row['requirement'] for row in checks], requirements)
        self.assertEqual([row['status'] for row in checks], ['passed', 'passed', 'unverified', 'unverified'])
        self.assertEqual([row['kind'] for row in checks], ['screenshot', 'record', None, None])
        mime, png = self.get(first_path + '/0')
        self.assertEqual(mime, 'image/png')
        self.assertTrue(png.startswith(b'\x89PNG'))
        self.assertEqual(self.get(first_path + '/1'), ('text/plain; charset=utf-8', b'observed cwd: repo-b'))
        self.get(first_path + '/2', status=404)
        self.get(first_path, status=403, headers={})
        self.get(first_path + '/1', status=403, headers={'X-Session-Client': 'panel', 'Origin': 'https://other.invalid'})
        other = self.profile.store.save_item({'title': 'Other task', 'project_id': self.project['id'],
                                              'provider_id': None, 'state': 'todo', 'session_key': None})
        self.get(first_path.replace(task, other['id']), status=404)
        self.get(first_path.replace(task, other['id']) + '/0', status=404)
        with self.profile.store.connection() as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0], 0)
        self.assertIsNone(self.profile.store.get_item(task)['accepted_delivery_id'])

        changes = cards[-1]['body']['elements'][2]['value']
        body = {key: changes[key] for key in ('delivery_id', 'verdict', 'expected_revision', 'progress_revision')}
        self.service.review_task_delivery(task, {**body, 'reason': 'Please repeat this check', 'confirmed': True,
                                                 'client_token': 'request-repair'})
        marker.unlink()
        second = self.pump()
        second_id = second['flow']['attention']['delivery_id']
        self.assertNotEqual(first_id, second_id)
        second_path = prefix + second_id + '/evidence'
        self.assertEqual(self.profile.store.get_item(task)['current_delivery_id'], second_id)
        latest = self.get(second_path)
        self.assertEqual(latest['delivery_id'], second_id)
        self.assertEqual([row['requirement'] for row in latest['checks']], requirements)
        self.assertTrue(all(row['status'] == 'unverified' and row['kind'] is None for row in latest['checks']))
        self.get(second_path + '/0', status=404)
        self.assertEqual(self.get(first_path + '/0')[1], png)
        with self.profile.store.connection() as connection:
            reviews = connection.execute('SELECT delivery_id,verdict FROM task_reviews').fetchall()
            self.assertEqual([tuple(row) for row in reviews], [(first_id, 'changes_requested')])

    def test_no_brief_uses_manifest_requirements_and_checks_current_bytes(self):
        self.configure_verification(WRITE_EVIDENCE)
        view = self.pump()
        task, delivery = self.item['id'], view['flow']['attention']['delivery_id']
        path = f'/api/workspace/agent-tasks/{task}/deliveries/{delivery}/evidence'
        checks = self.get(path)['checks']
        self.assertEqual([row['requirement'] for row in checks], ['Menu', 'Process', 'Two computers'])
        output = self.profile.data_dir / 'automation-verification' / view['flow']['id'] / view['step']['id'] / 'evidence'
        (output / 'process.txt').write_text('observed cwd: repo-a', encoding='utf-8')
        self.assertEqual(self.get(path)['checks'][1]['status'], 'unverified')
        self.get(path + '/1', status=404)
        self.assertEqual(self.get(path + '/0')[0], 'image/png')

    def test_historical_passed_screenshot_must_still_decode_when_viewed(self):
        bad_png = rgb_png(1, 1, b'damaged pixels')
        self.configure_verification(WRITE_EVIDENCE + f"\n(root / 'screen.png').write_bytes({bad_png!r})")
        # The previous producer checked PNG chunks and recorded these exact bytes as passed.
        with patch('PIL.PngImagePlugin.PngImageFile.load'):
            view = self.pump()
        old_check = view['step']['result']['receipt']['evidence'][0]
        self.assertEqual(old_check['status'], 'passed')
        self.assertEqual(old_check['artifact']['sha256'], hashlib.sha256(bad_png).hexdigest())
        task, delivery = self.item['id'], view['flow']['attention']['delivery_id']
        path = f'/api/workspace/agent-tasks/{task}/deliveries/{delivery}/evidence'
        for _ in range(2):
            checks = self.get(path)['checks']
            self.assertEqual([(row['status'], row['kind']) for row in checks],
                             [('unverified', None), ('passed', 'record'), ('unverified', None)])
            self.get(path + '/0', status=404)
            self.assertEqual(self.get(path + '/1')[1], b'observed cwd: repo-b')
