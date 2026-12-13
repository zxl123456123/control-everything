import { randomUUID } from 'node:crypto'
import type {
  AgentChatHandoffParams,
  AgentChatHandoffState
} from '../../../../shared/agent-chat-handoff'
import {
  agentSessionScopeKey,
  type AgentSessionRecord,
  type StoredAgentChatHandoff
} from '../../../../shared/agent-session-record'
import {
  agentChatPermissionModes,
  chatModelSupportsAutoMode,
  effectiveChatPermissionMode
} from '../../../../shared/agent-chat-permission-mode'
import { createStructuredAgentSessionId } from '../../../../shared/structured-agent-session-create'
import { structuredAgentSessionPayloadFingerprint } from '../../../../shared/structured-agent-session-mutation'
import {
  agentSessionRefusalError,
  isAgentSessionRefusalError
} from '../../../../shared/agent-session-wire-refusals'
import { isFloatingWorkspaceId } from '../../../../shared/floating-workspace-worktree'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import { isTuiAgentEnabled } from '../../../../shared/tui-agent-selection'
import { detectAgentsOnHost } from '../../../preflight/workspace-agent-detection'
import type { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/structured-agent-session-host'
import { chatHandoffRootVisible } from '../../../native-chat/agent-session-wire/structured-agent-session-handoff-close'
import type { AgentSessionJournal } from '../../../native-chat/agent-session-journal/journal-store'
import { shouldQueueStructuredAgentSessionSend } from '../../../native-chat/agent-session-wire/structured-agent-session-queued-messages'
import { structuredAgentSessionSendBlock } from '../../../native-chat/agent-session-wire/structured-agent-session-send-preparation'
import { structuredAgentSessionLaunchPermission } from '../../../native-chat/agent-session-wire/structured-agent-session-launch-permission'
import type { RpcContext } from '../core'
import {
  requireInstalledStructuredHost,
  requireStructuredAgentAudience,
  structuredCallerFor
} from './structured-agent-session-gate'
import {
  commitStructuredAgentSessionCreate,
  prepareStructuredAgentSessionCreateForWorktree
} from './structured-agent-session-create'
import { freezeChatHandoff, frozenChatHandoffCreate } from './chat-handoff-intent'

type Runtime = RpcContext['runtime']

function publicState(row?: StoredAgentChatHandoff): AgentChatHandoffState {
  if (!row) return { state: 'none' }
  const { state, operationId, targetAgent, targetSessionId, text, reason } = row
  return {
    state,
    operationId,
    targetAgent,
    targetSessionId,
    text,
    ...(reason ? { reason } : {}),
    ...(state === 'delivered' && row.frozen ? { firstMessageId: row.frozen.firstMessageId } : {})
  }
}

function requireAvailableSettings(runtime: Runtime, target: string): void {
  if (
    !isTuiAgent(target) ||
    !isTuiAgentEnabled(target, runtime.getClientAgentLaunchSettings().disabledTuiAgents)
  ) {
    throw new Error(target + ' is disabled or unavailable on this workspace host.')
  }
}

async function requireAvailable(runtime: Runtime, source: AgentSessionRecord, target: string) {
  requireAvailableSettings(runtime, target)
  if (source.provider === target || isFloatingWorkspaceId(source.location.workspaceId)) {
    throw new Error('Choose a different agent in a project chat.')
  }
  const id = source.location.workspaceId
  const host = await runtime.resolveAgentDetectionHost(id)
  if (!(await detectAgentsOnHost(host)).includes(target)) {
    throw new Error(target + ' was not detected on this workspace host.')
  }
  if (!(await runtime.getStructuredAgentSessionCreateSupport('id:' + id, target)).supported) {
    throw new Error(target + ' cannot run a structured chat in this workspace.')
  }
}

function sourceReady(
  host: StructuredAgentSessionHost,
  record: AgentSessionRecord,
  journal: AgentSessionJournal
) {
  const work = host.currentWork(record.sessionId)
  if (!chatHandoffRootVisible(host.deps.store, record))
    throw new Error('The source chat tab is closed.')
  if (!work) return false
  if (
    structuredAgentSessionSendBlock(record) ||
    record.lease.unreconciled ||
    record.lease.claimStatus === 'conflicted'
  ) {
    throw new Error(
      'The source chat has unresolved work or ownership. Reopen it before handing off.'
    )
  }
  return !shouldQueueStructuredAgentSessionSend({ record, work, journal })
}

function reasonFor(error: unknown): string {
  const message = isAgentSessionRefusalError(error)
    ? error.refusal.message
    : error instanceof Error
      ? error.message
      : 'The host could not prepare the handoff.'
  return message.slice(0, 2048) || 'The host could not prepare the handoff.'
}

async function save(
  host: StructuredAgentSessionHost,
  sourceId: string,
  row: StoredAgentChatHandoff
) {
  const result = await host.deps.store.transitionHandoff(sourceId, (record) => {
    if (record.chatHandoff?.operationId !== row.operationId)
      throw new Error('The source handoff changed.')
    return { ...record, chatHandoff: row }
  })
  return result.chatHandoff!
}

async function dispatch(
  host: StructuredAgentSessionHost,
  runtime: Runtime,
  sourceId: string,
  journal: AgentSessionJournal
): Promise<StoredAgentChatHandoff | undefined> {
  const store = host.deps.store
  const source = store.getRecord(sourceId)
  let row = source?.chatHandoff
  if (!source || !row || row.state !== 'waiting') return row

  // Founding commits the target record and first submission in one transaction. A lost return
  // is resolved by that exact message, even if permissions, the source turn or its fence changed.
  if (row.frozen && store.getRecord(row.targetSessionId)) {
    const receipt = await host.journalSubmission(row.targetSessionId, row.frozen.firstMessageId)
    if (!receipt) return row
    return save(host, sourceId, { ...row, state: 'delivered', reason: undefined })
  }
  if (
    row.frozen &&
    host.deps.journalDatabase.db
      .prepare('SELECT 1 FROM agent_session_records WHERE session_id = ?')
      .get(row.targetSessionId)
  ) {
    // The transaction landed but its record is unavailable in this process. A restart can
    // reconcile it. Do not replace or replay until the original submission can be inspected.
    return row
  }

  let commitStarted = false
  try {
    if (row.sourceClearId !== source.providerContextBoundary?.operationId) {
      throw new Error(
        'The source conversation was cleared before the handoff. Review and resend the follow-up.'
      )
    }
    if (!sourceReady(host, source, journal)) return row
    await requireAvailable(runtime, source, row.targetAgent)
    const mode = await structuredAgentSessionLaunchPermission(host.deps, source)
    const targetSupport = agentChatPermissionModes(row.targetAgent)
    if (!mode || !targetSupport?.modes.includes(mode)) {
      throw new Error(row.targetAgent + ' cannot preserve the current approval setting.')
    }
    if (row.frozen && mode !== row.frozen.permissionMode) {
      throw new Error('The approval setting changed before delivery. Review it and send again.')
    }
    const incoming = source.chatHandoffSourceId
      ? store.getRecord(source.chatHandoffSourceId)?.chatHandoff
      : undefined
    const frozen =
      row.frozen ?? freezeChatHandoff(source, row.text, journal.snapshot().items, mode, incoming)
    const caller = { callerKey: row.callerKey }
    const create = frozenChatHandoffCreate(row, frozen)
    const prepared = await prepareStructuredAgentSessionCreateForWorktree({
      runtime,
      ensureHost: async () => host,
      ...create,
      caller,
      atRest: true
    })
    const location = prepared.attachParams.location
    if (
      agentSessionScopeKey(location) !== agentSessionScopeKey(source.location) ||
      location.workspaceKind !== source.location.workspaceKind
    ) {
      throw new Error('The workspace moved to a different execution host or directory.')
    }
    if (
      effectiveChatPermissionMode(
        targetSupport,
        mode,
        chatModelSupportsAutoMode(
          prepared.catalogModels ?? [],
          prepared.attachParams.options?.model
        )
      ) !== mode
    )
      throw new Error(
        row.targetAgent + ' cannot preserve the current approval setting with its model.'
      )
    requireAvailableSettings(runtime, row.targetAgent)
    const latest = store.getRecord(sourceId)
    if (
      !latest ||
      latest.permissionMode !== source.permissionMode ||
      !sourceReady(host, latest, journal)
    )
      return row
    if (!row.frozen) row = await save(host, sourceId, { ...row, frozen })
    // Target creation takes the distinct target's lock. Refuse an explicit change of mode even if
    // it happened while the source snapshot was being committed.
    if (!host.chatHandoffWake.has(sourceId) || !sourceReady(host, latest, journal)) return row
    commitStarted = true
    const result = await commitStructuredAgentSessionCreate({
      runtime,
      caller,
      prepared: { ...prepared, embeddedHandoff: sourceId, tab: null },
      activate: false
    })
    if (!result.ok) {
      commitStarted =
        !result.refusal.createAttemptRefusedBeforeCommit &&
        (result.refusal.code === 'agent_session_operation_unknown' ||
          store.getRecord(row.targetSessionId) !== null)
      throw new Error(result.refusal.message)
    }
    return save(host, sourceId, { ...row, state: 'delivered', reason: undefined })
  } catch (error) {
    // Once creation could have committed, keep the frozen IDs and never give the user a second
    // operation for this follow-up. A read/reopen resolves the original target.
    const reason = reasonFor(error)
    return save(host, sourceId, { ...row, state: commitStarted ? 'waiting' : 'failed', reason })
  }
}

function observeWaiting(host: StructuredAgentSessionHost, runtime: Runtime, id: string) {
  if (host.chatHandoffWake.has(id)) return
  let scheduled = false
  let changed = false
  const wake = () => {
    if (host.currentWork(id)?.working()) return
    if (scheduled) {
      changed = true
      return
    }
    scheduled = true
    void host
      .withChatHandoffSource(id, (journal) => dispatch(host, runtime, id, journal))
      .then((row) => {
        if (row?.state !== 'waiting') host.chatHandoffWake.delete(id)
      })
      .catch((error) =>
        host.deps.logger.warn('checking a pending chat handoff failed', {
          scope: 'chat-handoff',
          sessionId: id,
          error
        })
      )
      .finally(() => {
        scheduled = false
        if (changed && host.chatHandoffWake.get(id) === wake) {
          changed = false
          wake()
        }
      })
  }
  host.chatHandoffWake.set(id, wake)
}

export async function handleStructuredAgentSessionHandoff(
  params: AgentChatHandoffParams,
  ctx: RpcContext
): Promise<AgentChatHandoffState> {
  requireStructuredAgentAudience(ctx, params.targetAgent)
  const { sessionId, targetAgent, operationId, expectedRuntimeFence, text } = params
  const host = await requireInstalledStructuredHost(ctx, sessionId)
  const { callerKey } = structuredCallerFor(ctx)
  const row = await host.withChatHandoffSource(sessionId, async (journal) => {
    const source = host.deps.store.getRecord(sessionId)
    if (!source)
      throw agentSessionRefusalError('agent_session_identity_required', { reason: 'recordMissing' })
    const accepted = await host.deps.store.acceptChatHandoff(
      sessionId,
      {
        state: 'waiting',
        operationId,
        expectedRuntimeFence,
        ...(source.providerContextBoundary
          ? { sourceClearId: source.providerContextBoundary.operationId }
          : {}),
        text,
        targetAgent,
        callerKey,
        targetSessionId: createStructuredAgentSessionId(targetAgent, randomUUID)
      },
      structuredAgentSessionPayloadFingerprint({
        method: 'agentSession.handoff',
        sessionId,
        fields: { targetAgent, text, expectedRuntimeFence }
      })
    )
    if (accepted.state !== 'waiting') return accepted
    if (source.chatHandoff?.operationId !== operationId) {
      // Check even when the source is busy. A vanished selection is a definite refusal and
      // returns the user's text immediately without waiting for the old agent to finish.
      try {
        if (!sourceReady(host, source, journal))
          await requireAvailable(ctx.runtime, source, targetAgent)
      } catch (error) {
        return save(host, sessionId, { ...accepted, state: 'failed', reason: reasonFor(error) })
      }
    }
    observeWaiting(host, ctx.runtime, sessionId)
    return dispatch(host, ctx.runtime, sessionId, journal)
  })
  if (row?.state !== 'waiting') host.chatHandoffWake.delete(sessionId)
  return publicState(row)
}

export async function readStructuredAgentSessionHandoff(
  { sessionId }: { sessionId: string },
  ctx: RpcContext
): Promise<AgentChatHandoffState> {
  const host = await requireInstalledStructuredHost(ctx, sessionId)
  const row = host.deps.store.getRecord(sessionId)?.chatHandoff
  if (row) requireStructuredAgentAudience(ctx, row.targetAgent)
  if (row?.state === 'waiting') {
    observeWaiting(host, ctx.runtime, sessionId)
    host.chatHandoffWake.get(sessionId)?.()
  }
  return publicState(row)
}
