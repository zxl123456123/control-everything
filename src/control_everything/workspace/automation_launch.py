"""Execute persisted native operations without turning intermediate replies into deliveries."""

from control_everything.input_validation import ProfileError
from control_everything.workspace.native_progress import packed, trusted_snapshot

READ_ONLY_REFUSALS = ('read_only_launch_args_unsupported', 'read_only_command_override_unsupported')

class AutomationLaunch:
    def __init__(self, queue, adapter):
        self.queue, self.adapter = queue, adapter

    def _unknown(self, lease, step, reason):
        if step['status'] == 'unknown':
            return step
        result = {'reason': reason}
        if reason == 'observation_unavailable':
            result['stage_started_at'] = step['result'].get('stage_started_at', step['updated_at'])
        return self.queue.record(lease, step, 'unknown', result=result)

    def prepare(self, lease, step, *, cancel_event=None):
        if (step['status'] == 'completed' or not self.adapter.available
                or cancel_event is not None and cancel_event.is_set()):
            return step
        self.queue.renew(lease)
        if step['status'] == 'reserved':
            step = self.queue.record(lease, step, 'dispatching')
        try:
            payload = step['request']['input']
            directory = payload['directory']['path']
            if self.queue.uses_assignment_directory(step['flow_id']):
                scope = self.adapter.prepare_scope(directory, by_directory=True, cancel_event=cancel_event)
            else:
                scope = self.adapter.prepare_scope(directory, payload['request']['worktree_id'],
                                                   cancel_event=cancel_event)
        except ProfileError:
            raise
        except Exception:
            return self._unknown(lease, step, 'scope_unavailable')
        return self.queue.record(lease, step, 'completed', result={'scope': scope})

    def run(self, lease, step, *, cancel_event=None):
        if (step['status'] in ('completed', 'failed', 'cancelled', 'cancelling') or not self.adapter.available
                or cancel_event is not None and cancel_event.is_set()):
            return step
        self.queue.renew(lease)
        if step['binding']:
            return self.observe(lease, step, cancel_event)
        if step['status'] == 'reserved':
            step = self.queue.record(lease, step, 'dispatching')
        params = {**step['request']['params'], 'operationId': step['operation_id']}
        try:
            # The native create operation first replays/reconciles this exact ID and request.
            # Its pinned runtime identity prevents a fresh runtime from reissuing a lost start.
            reply = self.adapter.create(params, cancel_event=cancel_event)
        except ProfileError:
            raise
        except Exception:
            return self._unknown(lease, step, 'launch_unavailable')
        if (params.get('readOnly') is True and reply.get('contractVersion') == 1
                and reply.get('refused') is True and reply.get('reason') in READ_ONLY_REFUSALS):
            return self.queue.record(lease, step, 'failed', result={'reason': reply['reason']})
        binding = reply.get('binding') or {}
        if (reply.get('contractVersion') != 1
                or any(binding.get(key) != params[key] for key in ('runtimeId', 'environmentId', 'worktreeId', 'agent'))
                or any(binding.get(key) is None for key in ('terminalHandle', 'paneKey', 'ptyId',
                    'processIncarnation', 'statusProcessIncarnation', 'generation'))):
            return self._unknown(lease, step, 'binding_changed')
        return self.queue.record(lease, step, 'running', binding=binding, result={})

    def observe(self, lease, step, cancel_event, *, at_deadline=False):
        try:
            facts = self.adapter.observe(step['binding'], timeout=.75, cancel_event=cancel_event)
        except ProfileError:
            raise
        except Exception:
            return step if at_deadline else self._unknown(lease, step, 'observation_unavailable')
        if not trusted_snapshot({'terminal_binding_json': packed(step['binding'])}, facts):
            return step
        status = facts['status']
        if any(status.get(key) for key in ('interrupted', 'isReplay', 'sessionBoundary', 'restoredUnconfirmed')):
            return step
        state = status.get('state')
        text = status.get('lastAssistantMessage')
        started, ended = status.get('turnStartedAt'), status.get('turnEndedAt')
        if (state == 'done' and status.get('turnEndDisposition') == 'identified'
                and not status.get('lastAssistantMessageIsToolOutput') and started is not None and ended is not None
                and ended >= started and isinstance(text, str) and text.strip()):
            return self.queue.record(lease, step, 'completed', binding=facts['binding'], result={'text': text, 'facts': facts})
        if step['status'] == 'unknown' and state in ('working', 'waiting', 'blocked', 'running', 'done'):
            # The binding is observable again. An unfinished result still uses the original deadline.
            return self.queue.record(lease, step, 'running', binding=facts['binding'],
                                     result={'stage_started_at': step['result'].get('stage_started_at', step['updated_at'])})
        return step
