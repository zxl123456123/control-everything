"""Real PanelServer lifecycle assembly over disposable planning SQLite."""
import threading
import time
from unittest.mock import Mock, patch

from control_everything.http.gateway import HOST, PanelHandler, PanelServer
from tests.backend.test_automation_queue import AutomationQueueFixture
from tests.backend.test_automation_consumer import PlanningHost


class ConsumerAssemblyTests(AutomationQueueFixture):
    def setUp(self):
        super().setUp()
        self.server = PanelServer((HOST, 0), PanelHandler)
        self.server.workspace, self.server.profile = self.service, self.profile
        self.host = PlanningHost()
        self.runtime = Mock(ready=True)
        self.adapter_patch = patch('control_everything.integrations.workbench_progress.WorkbenchProgressAdapter',
                                   return_value=self.host)
        self.adapter_patch.start()
        self.addCleanup(self.adapter_patch.stop)
        self.addCleanup(self.server.server_close)

    def test_attach_consumes_authorized_event_and_replacement_keeps_wait(self):
        self.server.attach_workbench_runtime(self.runtime)
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            with self.profile.store.connection() as connection:
                flow = connection.execute('SELECT status FROM automation_flows').fetchone()
            if flow is not None and flow['status'] == 'waiting_external':
                break
            self.server.automation_consumer_service.wake()
            threading.Event().wait(.02)
        else:
            self.fail('Planning did not reach durable waiting')
        self.assertEqual(len(self.host.calls), 3)
        self.assertEqual(flow['status'], 'waiting_external')
        with self.profile.store.connection() as connection:
            attention = connection.execute('SELECT attention_json FROM automation_flows').fetchone()[0]
        self.assertIn('verification_not_configured', attention)
        previous = self.server.automation_consumer_service
        self.server.attach_workbench_runtime(self.runtime)
        self.assertFalse(previous.thread.is_alive())
        self.server.automation_consumer_service.close()
        self.assertEqual(len(self.host.calls), 3)

    def test_connector_is_installed_before_wait_and_replaced_after_reassembly(self):
        from types import SimpleNamespace
        from control_everything.http.desktop import Desktop
        from control_everything.workspace.automation_consumer import AutomationConsumer
        from control_everything.workspace.native_progress import digest
        from tests.backend.test_automation_queue import bind_actor, designate_actor
        from tests.backend.test_automation_decisions import QUESTION
        bind_actor(self.profile.store, self.project['id'], 'actor')
        designate_actor(self.profile.store, self.item['id'], 'actor')
        self.host.kind, self.host.verdict, self.host.decision = 'feature', 'discuss', QUESTION
        from control_everything.workspace.automation_flow import AutomationQueue
        queue = AutomationQueue(self.profile.store)
        consumer = AutomationConsumer(queue, self.host)
        for _ in range(11):
            consumer.run_once()
        queue.release(consumer.lease)
        route = dict(producer_id='father', channel_account_id='account', app_id='app', chat_id='chat',
                     project_id=self.project['id'], device_id='device', generation=1)
        device = dict(hub_origin='https://hub.example.test', device_id='device', generation=1,
                      credential_revision=1, routes=[dict(route,route_ref=digest(route))])
        issued = threading.Event()
        def publish(value):
            self.assertEqual(value['route_ref'],digest(route))
            issued.set()
            return {'id':'card','state':'sent'}
        connector = SimpleNamespace(current_binding=lambda:device, decision_snapshot=lambda:device,
                                    refresh_decision_context=lambda:device, publish_waiting_card=publish)
        Desktop(self.server,self.runtime,connector=connector)
        self.assertTrue(issued.wait(5))
        old = self.server.automation_consumer_service
        self.assertEqual(connector.on_mailbox, old.wake)
        self.server.attach_workbench_runtime(self.runtime)
        worker = self.server.automation_consumer_service
        self.assertEqual(connector.on_mailbox, worker.wake)
        self.assertIsNone(old.consumer.on_wait)
        self.assertIsNone(old.consumer.queue.decisions.send)
        device['routes'] = []
        self.assertEqual(worker.consumer.queue.decisions.snapshot()['routes'], [])
        self.server.server_close()
        self.assertIsNone(connector.on_mailbox)

    def test_decision_http_routes_reserve_one_follow_up_on_the_owning_worker(self):
        import json
        from http.client import HTTPConnection
        from tests.backend.test_automation_decisions import QUESTION
        self.host.kind, self.host.verdict, self.host.decision = 'feature', 'discuss', QUESTION
        self.server.expected_host = f'{HOST}:{self.server.server_port}'
        self.server.origin = self.server.local_origin = 'http://' + self.server.expected_host
        self.server.csrf_token = 'fixture-assembly'
        self.server.attach_workbench_runtime(self.runtime)
        thread = threading.Thread(target=self.server.serve_forever)
        thread.start()
        self.addCleanup(thread.join,3)
        self.addCleanup(self.server.shutdown)
        def call(body=None, suffix='', **extra):
            connection = HTTPConnection(HOST,self.server.server_port,timeout=5)
            try:
                connection.request('GET' if body is None else 'POST',
                    f"/api/workspace/tasks/{self.item['id']}/automation-decision{suffix}",
                    json.dumps(body) if body is not None else None,
                    {'Origin':self.server.origin,'X-Session-CSRF':self.server.csrf_token,
                     'Content-Type':'application/json','X-Session-Client':'panel', **extra})
                response = connection.getresponse()
                return response.status, json.loads(response.read())
            finally:
                connection.close()
        deadline = time.monotonic()+6
        while time.monotonic() < deadline:
            self.server.automation_consumer_service.wake()
            status, question = call()
            self.assertEqual(status, 200, question)
            if question['kind']=='plan_choice':
                break
            time.sleep(.03)
        else:
            self.fail('No current decision')
        self.assertEqual(call(**{'X-CE-Proxy-Token':'proxy'})[0],403)
        ref = question['ref']
        body = dict(ref=ref, client_token='request', confirmed=True, action='choose', option_id='left')
        self.assertEqual(call(body, **{'X-Session-CSRF':'wrong'})[0],403)
        self.assertEqual(call({**body,'actor':'local_owner'})[0],422)
        status, response = call(body)
        self.assertEqual(status,200,response)
        self.assertEqual(response['disposition'],'applied')
        self.assertEqual(call(body)[1]['disposition'],'replayed')
        self.assertEqual(call(dict(ref=ref,client_token='request'),'/status')[1]['result_ref'],response['result_ref'])
        self.assertEqual(call(dict(body,option_id='right'))[0],409)
        status, late = call(dict(body,client_token='late',option_id='right'))
        self.assertEqual(status,409)
        self.assertEqual(late['latest_result'],'桌面已选择「Left」')
        self.assertEqual(call(dict(ref=ref,client_token='late'),'/status'),(200,late))
        self.assertEqual(call()[1]['latest_result'],late['latest_result'])

    def test_failed_old_close_preserves_adapter_and_does_not_replace(self):
        old = Mock()
        old.close.side_effect = RuntimeError('automation_consumer_close_timeout')
        self.server.automation_consumer_service = old
        self.server.workbench_runtime = 'old-runtime'
        self.service.native_progress.adapter = 'old-adapter'
        try:
            with self.assertRaisesRegex(RuntimeError, 'automation_consumer_close_timeout'):
                self.server.attach_workbench_runtime(self.runtime)
            self.assertIs(self.server.automation_consumer_service, old)
            self.assertEqual(self.server.workbench_runtime, 'old-runtime')
            self.assertEqual(self.service.native_progress.adapter, 'old-adapter')
        finally:
            old.close.side_effect = None

    def test_close_failure_still_closes_socket_without_closing_live_runtime_users(self):
        old, observer = Mock(), Mock()
        old.close.side_effect = RuntimeError('automation_consumer_close_timeout')
        self.server.automation_consumer_service = old
        self.server.native_progress_observer = observer
        try:
            with self.assertRaisesRegex(RuntimeError, 'automation_consumer_close_timeout'):
                self.server.server_close()
            self.assertEqual(self.server.socket.fileno(), -1)
            observer.close.assert_not_called()
            self.assertIs(self.server.automation_consumer_service, old)
        finally:
            old.close.side_effect = None

    def test_new_start_failure_closes_partial_services(self):
        with patch('control_everything.workspace.automation_consumer.AutomationConsumerService') as factory, \
             patch('control_everything.workspace.native_progress_observer.NativeProgressObserver') as observer:
            factory.return_value.start.side_effect = RuntimeError('synthetic_start_failure')
            with self.assertRaisesRegex(RuntimeError, 'synthetic_start_failure'):
                self.server.attach_workbench_runtime(self.runtime)
            factory.return_value.close.assert_called_once()
            observer.return_value.close.assert_called_once()

    def test_original_consumer_error_survives_secondary_reader_failure(self):
        old, reader = Mock(), Mock()
        original = RuntimeError('automation_consumer_close_timeout')
        old.close.side_effect = original
        reader.close.side_effect = ValueError('secondary_reader_failure')
        self.server.automation_consumer_service = old
        self.server.news_reader = reader
        try:
            with self.assertRaises(RuntimeError) as caught:
                self.server.server_close()
            self.assertIs(caught.exception, original)
            self.assertEqual(self.server.socket.fileno(), -1)
        finally:
            old.close.side_effect = None

    def test_attach_does_not_invent_authorization_from_ordinary_task(self):
        with self.profile.store.connection() as connection:
            connection.execute('DELETE FROM automation_events')
        self.server.attach_workbench_runtime(self.runtime)
        service = self.server.automation_consumer_service
        service.wake()
        service.close()
        self.assertEqual(self.host.calls, [])
        with self.profile.store.connection() as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM automation_flows').fetchone()[0], 0)

    def test_start_error_survives_consumer_cleanup_failure_and_cleans_observer(self):
        with patch('control_everything.workspace.automation_consumer.AutomationConsumerService') as factory, \
             patch('control_everything.workspace.native_progress_observer.NativeProgressObserver') as observer:
            original = RuntimeError('synthetic_start_failure')
            factory.return_value.start.side_effect = original
            factory.return_value.close.side_effect = RuntimeError('synthetic_cleanup_failure')
            try:
                with self.assertRaises(RuntimeError) as caught:
                    self.server.attach_workbench_runtime(self.runtime)
                self.assertIs(caught.exception, original)
                observer.return_value.close.assert_called_once()
                self.assertIs(self.server.automation_consumer_service, factory.return_value)
                self.assertIsNone(self.server.native_progress_observer)
            finally:
                factory.return_value.close.side_effect = None

    def test_gateway_injects_real_verifier_and_owns_evidence_path(self):
        import sys
        import json
        repo = self.root / 'repo'
        repo.mkdir()
        (repo / 'input.txt').write_text('fixed input', encoding='utf-8')
        with self.profile.store.connection() as connection:
            connection.execute('DELETE FROM automation_events WHERE id=?', (self.event['id'],))
        self.service.enable_task_automation(self.item['id'], {**self.body, 'verification': {
            'argv': [sys.executable, '-B', '-c', "print('real gateway verification')"],
            'source_files': ['input.txt'], 'timeout': 3}})
        self.server.attach_workbench_runtime(self.runtime)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with self.profile.store.connection() as connection:
                row = connection.execute("SELECT * FROM automation_steps WHERE kind='verify'").fetchone()
                flow = connection.execute('SELECT status FROM automation_flows').fetchone()
            if row and flow['status'] == 'awaiting_acceptance':
                break
            self.server.automation_consumer_service.wake()
            threading.Event().wait(.02)
        else:
            self.fail('Gateway verification did not reach waiting')
        result = json.loads(row['result_json'])
        output = self.profile.data_dir / 'automation-verification' / row['flow_id'] / row['id']
        self.assertEqual(result['output_dir'], str(output))
        self.assertEqual(result['receipt']['task_id'], self.item['id'])
        self.assertEqual(result['receipt']['step_id'], row['id'])
        self.assertEqual((output / 'stdout.log').read_bytes().strip(), b'real gateway verification')
        self.assertEqual(row['status'], 'completed')
        with self.profile.store.connection() as connection:
            delivery = connection.execute('SELECT * FROM task_deliveries').fetchone()
            item = connection.execute('SELECT * FROM task_items WHERE id=?',(self.item['id'],)).fetchone()
            self.assertEqual(delivery['source'], 'automation_verify')
            self.assertEqual(delivery['source_key'], row['id'])
            self.assertEqual(item['state'], 'review')
            self.assertIsNone(item['accepted_delivery_id'])
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM task_reviews').fetchone()[0], 0)
