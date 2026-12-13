import '../runtime/rpc/unused-default-rpc-methods.test-fixture'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildRegistry, type RpcContext, type RpcMethod } from '../runtime/rpc/core'
import { PLATFORM_CANDIDATE_CHAT_METHODS } from './platform-candidate-chat-methods'
import { structuredAgentSessionCreateFingerprint } from '../../shared/structured-agent-session-mutation'
import { structuredAgentSessionSendBody } from '../../shared/structured-agent-session-send-mutation'
import { publishHostDescriptor } from '../runtime/host-descriptor'
import { platformProgressEnvironmentId } from '../runtime/platform-task-progress-snapshot'
import { agentJournalSubmissionKey } from '../../shared/agent-session-journal-item-key'

const mock = vi.hoisted(() => ({
  prepare: vi.fn(), commit: vi.fn(), requireHost: vi.fn(), send: vi.fn(), journalSubmission: vi.fn(),
  getRecord: vi.fn(), status: vi.fn(), disabled: vi.fn(), resolve: vi.fn(), support: vi.fn(), turn: vi.fn()
}))
vi.mock('../runtime/rpc/methods/structured-agent-session-create', () => ({
  prepareStructuredAgentSessionCreateForWorktree: mock.prepare,
  commitStructuredAgentSessionCreate: mock.commit
}))
vi.mock('../runtime/rpc/methods/structured-agent-session-gate', () => ({
  requireInstalledStructuredHost: mock.requireHost,
  structuredCallerFor: () => ({ callerKey: 'local-test' })
}))

const runtimeId = 'runtime'
const repoId = 'repo'
const worktreeId = 'repo::/fixture/B'
const sessionId = 'codex_00112233_4455_4677_8899_aabbccddeeff'
const operationId = '1796887200000-00112233445546778899aabbccddeeff'
const registry = buildRegistry(PLATFORM_CANDIDATE_CHAT_METHODS)
const host = { deps: { store: { getRecord: mock.getRecord } }, send: mock.send,
  journalSubmission: mock.journalSubmission, journalTurnForSubmission: mock.turn, readStatusSummary: mock.status }
const runtime = {
  getRuntimeId: () => runtimeId, getClientSettings: () => ({ disabledTuiAgents: mock.disabled() }),
  resolveRuntimeFileTarget: mock.resolve, getStructuredAgentSessionCreateSupport: mock.support
}
const scope = () => ({ contractVersion: 1, runtimeId, environmentId: platformProgressEnvironmentId(runtimeId),
  repoId, worktreeId, sessionId, agent: 'codex' })
const start = () => ({ ...scope(), operationId, prompt: 'List compactly' })
const feedback = () => ({ ...scope(), operationId, fence: 2, text: 'Cards B only' })
const bound = () => ({ sessionId, provider: 'codex', lease: { runtimeFence: 2 }, providerHandleChain: [],
  location: { workspaceId: worktreeId, executionHostId: 'local', workspaceKind: 'git-worktree', wslDistro: null } })
function call(method: string, body: unknown, extra: Partial<RpcContext> = {}) {
  const target = registry.get('platform.candidateChat.' + method) as RpcMethod
  return target.handler(target.params!.parse(body), { runtime, caller: { kind: 'local-cli' }, ...extra } as RpcContext)
}

beforeEach(() => {
  vi.resetAllMocks()
  publishHostDescriptor(runtimeId, { installationId: '11111111-1111-4111-8111-111111111111' })
  mock.requireHost.mockResolvedValue(host)
  mock.getRecord.mockImplementation(bound)
  mock.resolve.mockResolvedValue({ worktree: { id: worktreeId, repoId }, executionHostId: 'local' })
  mock.support.mockResolvedValue({ supported: true })
  mock.disabled.mockReturnValue([])
  mock.prepare.mockResolvedValue({ prepared: true })
  mock.commit.mockResolvedValue({ ok: true })
  mock.send.mockResolvedValue({ ok: true })
  mock.status.mockReturnValue({ status: 'working' })
})

describe('local task candidate chats', () => {
  it('creates with an exact worktree, native default permissions, and a repeatable first message', async () => {
    mock.getRecord.mockReturnValueOnce(null)
    expect(await call('create', start())).toMatchObject({ worktreeId, sessionId, fence: 2, activity: 'working' })
    const request = mock.prepare.mock.calls[0][0]
    expect(request).toMatchObject({ agent: 'codex', worktree: 'id:' + worktreeId, atRest: true,
      envelope: { sessionId, clientOperationId: operationId, expectedRuntimeFence: null },
      firstMessage: { body: structuredAgentSessionSendBody(start().prompt, []) } })
    expect(request.options).toBeUndefined()
    expect(request.envelope.payloadFingerprint).toBe(structuredAgentSessionCreateFingerprint({
      sessionId, worktree: request.worktree, agent: 'codex', firstMessage: request.firstMessage
    }))
    expect(mock.commit.mock.calls[0][0].activate).toBe(false)
    await call('create', start())
    expect(mock.prepare.mock.calls[1][0].firstMessage).toEqual(request.firstMessage)
    expect(request.firstMessage.clientMessageId).not.toBe(operationId)
  })

  it('returns definite independent refusals before invoking the provider', async () => {
    mock.disabled.mockReturnValue(['codex'])
    expect(await call('create', start())).toEqual({ refused: true, reason: 'agent_disabled' })
    mock.disabled.mockReturnValue([])
    mock.support.mockResolvedValue({ supported: false })
    expect(await call('create', start())).toEqual({ refused: true, reason: 'agent_unavailable' })
    expect(mock.commit).not.toHaveBeenCalled()
    mock.support.mockResolvedValue({ supported: true })
    expect(await call('create', start())).toMatchObject({ sessionId, worktreeId })
  })

  it('fails closed on another caller, runtime, repo, worktree or provider session owner', async () => {
    await expect(call('observe', scope(), { caller: { kind: 'paired-device', deviceId: 'device' } } as Partial<RpcContext>))
      .rejects.toThrow('platform_owner_required')
    await expect(call('observe', { ...scope(), runtimeId: 'stale' })).rejects.toThrow('candidate_binding_changed')
    await expect(call('observe', { ...scope(), repoId: 'other' })).rejects.toThrow('candidate_workspace_changed')
    mock.getRecord.mockReturnValue({ ...bound(), location: { ...bound().location, workspaceId: 'repo::/fixture/A' } })
    for (const [name, params] of [['observe', scope()], ['send', feedback()], ['receipt', { ...scope(), operationId }]] as const) {
      await expect(call(name, params)).rejects.toThrow('candidate_binding_changed')
    }
    expect(mock.send).not.toHaveBeenCalled()
    expect(mock.journalSubmission).not.toHaveBeenCalled()
  })

  it('targets the named session, verifies the lease, and distinguishes provider acceptance from a local pending send', async () => {
    const submitted = { clientMessageId: operationId, providerItemId: null, dispatchState: 'pending' }
    mock.journalSubmission.mockResolvedValue(submitted)
    expect(await call('send', { ...feedback(), fence: 1 })).toMatchObject({ state: 'refused' })
    expect(mock.send).not.toHaveBeenCalled()
    expect(await call('send', feedback())).toEqual({ sessionId, operationId, state: 'pending', providerItemId: null })
    expect(mock.send.mock.calls[0][1]).toMatchObject({ envelope: { sessionId, clientOperationId: operationId,
      expectedRuntimeFence: 2 }, body: { blocks: [{ type: 'text', text: feedback().text }] } })
    mock.journalSubmission.mockResolvedValue({ ...submitted, dispatchState: 'accepted', providerItemId: 'native:turn:2' })
    expect(await call('receipt', { ...scope(), operationId })).toEqual({
      sessionId, operationId, state: 'accepted', providerItemId: 'native:turn:2'
    })
    expect(mock.journalSubmission).toHaveBeenCalledWith(sessionId, operationId)
    mock.journalSubmission.mockResolvedValue({ ...submitted, clientMessageId: 'different', dispatchState: 'accepted' })
    expect(await call('receipt', { ...scope(), operationId })).toMatchObject({ state: 'unknown' })
    expect(mock.send).toHaveBeenCalledTimes(1)
  })

  it('reconciles an uncertain send only against the same operation', async () => {
    for (const code of ['agent_session_operation_unknown', 'agent_session_ownership_unknown']) {
      mock.send.mockResolvedValue({ ok: false, refusal: { code } })
      mock.journalSubmission.mockResolvedValue(undefined)
      expect(await call('send', feedback())).toMatchObject({ state: 'unknown', providerItemId: null })
      mock.journalSubmission.mockResolvedValue({ clientMessageId: operationId, dispatchState: 'accepted',
        providerItemId: 'matching-provider-input' })
      expect(await call('send', feedback())).toMatchObject({ state: 'accepted', providerItemId: 'matching-provider-input' })
    }
    mock.send.mockResolvedValue({ ok: false, refusal: { code: 'agent_session_operation_invalid' } })
    expect(await call('send', feedback())).toMatchObject({ state: 'refused' })
  })

  it('links only a confirmed start for the submitted user item and checks the fence again after reading', async () => {
    const submitted = { clientMessageId: operationId, providerItemId: 'provider-item', dispatchState: 'accepted', fence: 2 }
    mock.journalSubmission.mockResolvedValue(submitted)
    const turn = { userItemId: agentJournalSubmissionKey(operationId), turnId: 'real-turn', state: 'running', startedAt: 1 }
    const read = () => call('receipt', { ...scope(), operationId })
    for (const candidate of [null, { ...turn, userItemId: 'different' }, { ...turn, startedAt: undefined },
      { ...turn, state: 'unverifiable' }]) {
      mock.turn.mockResolvedValue(candidate)
      expect(await read()).not.toHaveProperty('turnStarted')
    }
    mock.turn.mockResolvedValue(turn)
    expect(await read()).toEqual({ sessionId, operationId, state: 'accepted', providerItemId: 'provider-item', turnStarted: true })
    expect(mock.turn).toHaveBeenCalledWith(sessionId, operationId, 'provider-item')
    mock.journalSubmission.mockResolvedValueOnce({ ...submitted, fence: 1 })
    expect(await read()).not.toHaveProperty('turnStarted')
    mock.turn.mockImplementation(async () => {
      mock.getRecord.mockReturnValue({ ...bound(), lease: { runtimeFence: 3 } })
      return turn
    })
    await expect(read()).rejects.toThrow('candidate_binding_changed')
    expect(mock.send).not.toHaveBeenCalled()
  })

  it('does not disclose chat text or accept sender-supplied execution options', async () => {
    mock.status.mockReturnValue({ status: 'attention', latestPrompt: 'private', lastAssistantMessage: 'private' })
    const view = await call('observe', scope())
    expect(view).toMatchObject({ activity: 'blocked' })
    expect(JSON.stringify(view)).not.toContain('private')
    expect(() => call('create', { ...start(), permissionMode: 'no-approval' })).toThrow()
  })
})
