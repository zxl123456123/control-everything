"""Platform-independent checks for lease renewal and command denials."""
import time
import unittest


class ReliabilityTests(unittest.TestCase):
    def test_blocking_verification_renews_the_owner_lease(self):
        from control_everything.workspace.automation_consumer import AutomationConsumer

        renewed = []

        class Queue:
            def renew(self, lease):
                renewed.append(lease)
                return lease

        consumer = AutomationConsumer(Queue(), object())
        consumer.verify_renew_interval = 0.01

        def slow():
            time.sleep(0.05)
            return 'done'

        self.assertEqual(consumer._while_leased('lease', slow), 'done')
        self.assertGreaterEqual(len(renewed), 2)
        self.assertTrue(all(item == 'lease' for item in renewed))

    def test_command_denial_card_names_the_reason_and_cannot_start_work(self):
        from control_everything.integrations.remote_hub.service import _card_identity
        from control_everything.workspace.automation_human_decisions import command_denial_card, stage_timeout_card

        card = command_denial_card({'event_id': 'om-request', 'project_id': 'project',
                                    'reason': 'not_authorized', 'task_id': 'task'})
        self.assertIn('没有执行权限', card['body']['elements'][0]['content'])
        self.assertEqual(_card_identity({key: value for key, value in card.items() if key != 'project_id'}),
                         ('deny:om-request', 0))
        self.assertNotIn('argv', str(card))

        flow = {'id': 'flow', 'status': 'waiting_external', 'revision': 12, 'task_id': 'task', 'project_id': 'project',
                'context': {'requirement_revision': 3},
                'attention': {'reason': 'stage_timeout', 'step_id': 'step', 'kind': 'implement'}}
        stage = stage_timeout_card(flow)
        self.assertEqual([item['value']['action'] for item in stage['body']['elements'] if item['tag'] == 'button'],
                         ['retry', 'cancel'])
        self.assertEqual([item['value']['wait_revision'] for item in stage['body']['elements'] if item['tag'] == 'button'],
                         [12, 12])
