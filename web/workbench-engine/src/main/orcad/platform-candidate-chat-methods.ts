import { createHash } from 'node:crypto'
import { agentJournalSubmissionKey } from '../../shared/agent-session-journal-item-key'
import type { z } from 'zod'
import type { AgentJournalSubmission } from '../../shared/agent-session-journal-types'
import { agentSessionRefusalOperationState } from '../../shared/agent-session-refusal-retry'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host'
import { candidateChatMethods, type CandidateChatScope } from '../../shared/platform-candidate-chat-contract'
import { structuredAgentSessionCreateFingerprint } from '../../shared/structured-agent-session-mutation'
import {
  structuredAgentSessionMessageSendMutation,
  structuredAgentSessionSendBody
} from '../../shared/structured-agent-session-send-mutation'
import { structuredAgentSessionProviderSessionMetadata } from '../native-chat/agent-session-wire/structured-agent-session-history-result'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/structured-agent-session-host'
import { platformProgressEnvironmentId } from '../runtime/platform-task-progress-snapshot'
import { defineMethod, type RpcContext } from '../runtime/rpc/core'
import {
  prepareStructuredAgentSessionCreateForWorktree,
  commitStructuredAgentSessionCreate
} from '../runtime/rpc/methods/structured-agent-session-create'
import {
  requireInstalledStructuredHost,
  structuredCallerFor
} from '../runtime/rpc/methods/structured-agent-session-gate'

type Scope = z.infer<typeof CandidateChatScope>

async function checkedWorkspace(context: RpcContext, scope: Scope) {
  if (context.caller?.kind !== 'local-cli' || context.orchestrationCaller) {
    throw new Error('platform_owner_required')
  }
  if (scope.runtimeId !== context.runtime.getRuntimeId() ||
      scope.environmentId !== platformProgressEnvironmentId(scope.runtimeId) ||
      !scope.sessionId.startsWith(scope.agent + '_')) {
    throw new Error('candidate_binding_changed')
  }
  const target = await context.runtime.resolveRuntimeFileTarget('id:' + scope.worktreeId)
  if (target.executionHostId !== LOCAL_EXECUTION_HOST_ID || target.worktree.id !== scope.worktreeId ||
      target.worktree.repoId !== scope.repoId) {
    throw new Error('candidate_workspace_changed')
  }
}

function recordFor(host: StructuredAgentSessionHost, scope: Scope) {
  const record = host.deps.store.getRecord(scope.sessionId)
  if (!record || record.sessionId !== scope.sessionId || record.provider !== scope.agent ||
      record.location.executionHostId !== LOCAL_EXECUTION_HOST_ID || record.location.wslDistro !== null ||
      record.location.workspaceId !== scope.worktreeId || record.location.workspaceKind !== 'git-worktree') {
    throw new Error('candidate_binding_changed')
  }
  return record
}

async function hostFor(context: RpcContext, scope: Scope) {
  await checkedWorkspace(context, scope)
  const host = await requireInstalledStructuredHost(context, scope.sessionId)
  recordFor(host, scope)
  return host
}

function observed(host: StructuredAgentSessionHost, scope: Scope) {
  const record = recordFor(host, scope)
  const status = host.readStatusSummary(scope.sessionId)
  const providerId = structuredAgentSessionProviderSessionMetadata(record)?.id ?? null
  let activity = 'idle'
  if (status?.status === 'attention') activity = 'blocked'
  else if (status?.status === 'working' || status?.hostExecutionPhase === 'starting') activity = 'working'
  else if (status?.turnOutcome === 'failure') activity = 'failed'
  return {
    sessionId: scope.sessionId, runtimeId: scope.runtimeId, environmentId: scope.environmentId,
    repoId: scope.repoId, worktreeId: scope.worktreeId, agent: scope.agent,
    fence: record.lease.runtimeFence, activity, providerId
  }
}

function receipt(sessionId: string, operationId: string, submitted?: AgentJournalSubmission) {
  let state = 'unknown'
  let providerItemId: string | null = null
  if (submitted?.clientMessageId === operationId) {
    providerItemId = submitted.providerItemId
    if (submitted.dispatchState === 'accepted') state = providerItemId ? 'accepted' : 'pending'
    else if (submitted.dispatchState === 'rejected') state = 'refused'
    else state = submitted.dispatchState
  }
  return { sessionId, operationId, state, providerItemId }
}

export const PLATFORM_CANDIDATE_CHAT_METHODS = [
  defineMethod({
    name: 'platform.candidateChat.create',
    permission: 'workspace',
    params: candidateChatMethods['platform.candidateChat.create'],
    handler: async (params, context) => {
      await checkedWorkspace(context, params)
      const { agent, operationId, prompt, sessionId, worktreeId } = params
      if (sessionId.slice(agent.length + 1).replaceAll('_', '') !== operationId.slice(14)) {
        throw new Error('candidate_session_mismatch')
      }
      const worktree = 'id:' + worktreeId
      const disabled = () => context.runtime.getClientSettings().disabledTuiAgents.includes(agent)
      if (disabled()) return { refused: true, reason: 'agent_disabled' }
      const support = await context.runtime.getStructuredAgentSessionCreateSupport(worktree, agent)
      if (!support.supported) return { refused: true, reason: 'agent_unavailable' }
      const host = await requireInstalledStructuredHost(context)
      const existing = host.deps.store.getRecord(sessionId)
      if (existing) recordFor(host, params)
      // The create and its first send have independent durable operation ledger entries.
      const messageHash = createHash('sha256').update('first:' + operationId).digest('hex').slice(0, 32)
      const firstMessage = {
        clientMessageId: operationId.slice(0, 14) + messageHash,
        body: structuredAgentSessionSendBody(prompt, [])
      }
      const caller = structuredCallerFor(context)
      const prepared = await prepareStructuredAgentSessionCreateForWorktree({
        runtime: context.runtime, ensureHost: async () => host, caller, worktree, agent,
        envelope: {
          sessionId, clientOperationId: operationId, expectedRuntimeFence: null,
          payloadFingerprint: structuredAgentSessionCreateFingerprint({ sessionId, worktree, agent, firstMessage })
        },
        firstMessage, atRest: true
      })
      await checkedWorkspace(context, params)
      if (disabled()) return { refused: true, reason: 'agent_disabled' }
      const created = await commitStructuredAgentSessionCreate({
        runtime: context.runtime, caller, prepared, activate: false
      })
      if (!created.ok) throw new Error('candidate_creation_unconfirmed')
      return observed(host, params)
    }
  }),
  defineMethod({
    name: 'platform.candidateChat.observe', permission: 'workspace',
    params: candidateChatMethods['platform.candidateChat.observe'],
    handler: async (scope, context) => observed(await hostFor(context, scope), scope)
  }),
  defineMethod({
    name: 'platform.candidateChat.send', permission: 'workspace',
    params: candidateChatMethods['platform.candidateChat.send'],
    handler: async (params, context) => {
      const host = await hostFor(context, params)
      const { sessionId, operationId, fence, text } = params
      if (recordFor(host, params).lease.runtimeFence !== fence ||
          context.runtime.getClientSettings().disabledTuiAgents.includes(params.agent)) {
        return { sessionId, operationId, state: 'refused', providerItemId: null }
      }
      const result = await host.send(structuredCallerFor(context), {
        ...structuredAgentSessionMessageSendMutation({
          sessionId, clientOperationId: operationId, expectedRuntimeFence: fence,
          body: structuredAgentSessionSendBody(text, [])
        }),
        userSend: true
      })
      if (!result.ok && agentSessionRefusalOperationState(result.refusal.code) === 'settled-rejected') {
        return { sessionId, operationId, state: 'refused', providerItemId: null }
      }
      const submitted = await host.journalSubmission(sessionId, operationId)
      recordFor(host, params)
      return receipt(sessionId, operationId, submitted)
    }
  }),
  defineMethod({
    name: 'platform.candidateChat.receipt', permission: 'workspace',
    params: candidateChatMethods['platform.candidateChat.receipt'],
    handler: async (params, context) => {
      const host = await hostFor(context, params)
      const before = recordFor(host, params).lease.runtimeFence
      const submitted = await host.journalSubmission(params.sessionId, params.operationId)
      const result = receipt(params.sessionId, params.operationId, submitted)
      const turn = result.state === 'accepted' && result.providerItemId && submitted?.fence === before
        ? await host.journalTurnForSubmission(params.sessionId, params.operationId, result.providerItemId)
        : null
      await checkedWorkspace(context, params)
      if (recordFor(host, params).lease.runtimeFence !== before) throw new Error('candidate_binding_changed')
      if (turn?.turnId && turn.state !== 'unverifiable' && Number.isFinite(turn.startedAt) &&
          turn.userItemId === agentJournalSubmissionKey(params.operationId)) {
        return { ...result, turnStarted: true }
      }
      return result
    }
  })
]
