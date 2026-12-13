import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStructuredAgentSessionOperationId } from '../../../../shared/structured-agent-session-mutation'
import type { AgentChatHandoffParams } from '../../../../shared/agent-chat-handoff'
import type { AgentJournalRenderItem } from '../../../../shared/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../../../shared/agent-session-journal-item-key'
import type { AgentSessionRecord } from '../../../../shared/agent-session-record'
import { createStructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/structured-agent-session-logger'
import { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/structured-agent-session-registry'
import { claudeAndCodexAgents } from '../../../native-chat/agent-session-wire/structured-agent-session-adapter-router-test-support'
import {
  closeTestJournalHostDatabase,
  openTestJournalHostDatabase
} from '../../../native-chat/agent-session-journal/journal-host-database-test-support'
import {
  openTestAgentSessionRecordStore,
  seedTestAgentSessionRecordStore
} from '../../agent-session-record-store-test-harness'
import { foundAgentSessionRecord } from '../../agent-session-record-founding'
import type { AgentSessionRecordStore } from '../../agent-session-record-store'
import { detectAgentsOnHost } from '../../../preflight/workspace-agent-detection'
import type { RpcContext } from '../core'
import {
  handleStructuredAgentSessionHandoff as send,
  readStructuredAgentSessionHandoff as read
} from './structured-agent-session-handoff'
import { freezeChatHandoff } from './chat-handoff-intent'

vi.mock('../../../preflight/workspace-agent-detection', () => ({ detectAgentsOnHost: vi.fn() }))

const id = 'codex_handoff_fixture'
const location = {
  executionHostId: 'local' as const,
  workspaceKind: 'git-worktree' as const,
  workspaceId: 'workspace-fixture',
  wslDistro: null
}
let dir: string
let store: AgentSessionRecordStore
let host: StructuredAgentSessionHost
let ctx: RpcContext
let input: AgentChatHandoffParams
let source: AgentSessionRecord
const publishTab = vi.fn()
const targetLocation = vi.fn(() => location)

async function openHost() {
  store = await openTestAgentSessionRecordStore(dir)
  host = new StructuredAgentSessionHost({
    store,
    journalDatabase: openTestJournalHostDatabase(dir),
    agents: claudeAndCodexAgents(),
    claimKeyId: 'fixture-key',
    logger: createStructuredAgentSessionLogger(),
    idleSweep: { intervalMs: 60_000 },
    adapter: {
      open: vi.fn(),
      dispatch: vi.fn(),
      closeSession: vi.fn(),
      acquire: vi.fn(async () => {
        throw new Error('fixture has no provider account')
      })
    } as unknown as ConstructorParameters<typeof StructuredAgentSessionHost>[0]['adapter']
  })
  setStructuredAgentSessionHost(host)
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'chat-handoff-'))
  source = foundAgentSessionRecord(
    {
      sessionId: id,
      provider: 'codex',
      location,
      accountHome: { path: join(dir, 'source-account'), variable: 'CODEX_HOME' },
      options: { permissionMode: 'ask' }
    },
    { now: Date.now(), claimKeyId: 'fixture-key' }
  )
  await seedTestAgentSessionRecordStore(dir, {
    records: [source],
    sessionTabs: [{ tabId: 'chat-tab', sessionId: id }]
  })
  await openHost()
  vi.mocked(detectAgentsOnHost).mockResolvedValue(['codex', 'claude'])
  publishTab.mockClear()
  targetLocation.mockReturnValue(location)
  ctx = {
    clientId: 'fixture-client',
    runtime: {
      getClientAgentLaunchSettings: () => ({ disabledTuiAgents: [] }),
      resolveAgentDetectionHost: vi.fn(async () => ({ kind: 'local' })),
      getStructuredAgentSessionCreateSupport: vi.fn(async () => ({ supported: true })),
      resolveStructuredAgentSessionCreateIntent: vi.fn(
        async ({ envelope, agent }: { envelope: unknown; agent: string }) => ({
          envelope,
          location: targetLocation(),
          agent,
          provider: agent,
          accountHome: { path: join(dir, 'target-account'), variable: 'CLAUDE_CONFIG_DIR' },
          runtimeKind: 'native',
          options: { permissionMode: 'full-access' }
        })
      ),
      publishStructuredAgentSessionTab: publishTab
    }
  } as unknown as RpcContext
  input = {
    sessionId: id,
    operationId: createStructuredAgentSessionOperationId(randomUUID),
    expectedRuntimeFence: 1,
    targetAgent: 'claude',
    text: 'Check the change to widget.ts.'
  }
})

afterEach(async () => {
  setStructuredAgentSessionHost(null)
  await host.flushAllStreamedEvents()
  closeTestJournalHostDatabase(dir)
  await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('hands one opening message to the selected workspace agent, preserving the source and its approval mode', async () => {
  const [one, two] = await Promise.all([send(input, ctx), send(input, ctx)])
  expect(two).toEqual(one)
  if (one.state !== 'delivered') throw new Error(JSON.stringify(one))
  expect(store.getRecord(one.targetSessionId)).toMatchObject({
    provider: 'claude',
    location,
    permissionMode: 'ask',
    accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: join(dir, 'target-account') }
  })
  expect(store.listVisibleSessionIds()).toEqual([id])
  expect(one.firstMessageId).toBe(store.getRecord(id)?.chatHandoff?.frozen?.firstMessageId)
  expect((await host.journalSnapshot(id)).submissions).toHaveLength(0)
  const history = await host.journalSnapshot(one.targetSessionId)
  expect(history.submissions).toHaveLength(1)
  expect(history.items).toContainEqual(
    expect.objectContaining({
      body: expect.objectContaining({
        role: 'user',
        blocks: [expect.objectContaining({ text: expect.stringContaining(input.text) })]
      })
    })
  )
  expect(publishTab).not.toHaveBeenCalled()
  await expect(send({ ...input, text: 'different' }, ctx)).rejects.toMatchObject({
    refusal: { code: 'agent_session_operation_conflict', details: { reason: 'operationIdReused' } }
  })
  expect(await read({ sessionId: id }, ctx)).toEqual(one)
})

it.each(['working', 'approval'] as const)(
  'waits for the source %s gate before handing off',
  async (gate) => {
    const readWork = host.currentWork
    let held = true
    vi.spyOn(host, 'currentWork').mockImplementation((sid) => {
      const work = readWork(sid)
      if (work && sid === id && held) {
        return Object.assign(Object.create(work), {
          working: () => gate === 'working',
          hasActionablePrompt: () => gate === 'approval'
        })
      }
      return work
    })
    const pending = await send(input, ctx)
    expect(pending).toMatchObject({ state: 'waiting', targetAgent: 'claude', text: input.text })
    expect(store.listRecords()).toHaveLength(1)
    held = false
    host.publishWorkChanged(id)
    await vi.waitFor(() => expect(store.getRecord(id)?.chatHandoff?.state).toBe('delivered'))
    expect(store.listRecords()).toHaveLength(2)
  }
)

it('reconciles the target journal after losing the create reply and reopening the durable source', async () => {
  const create = host.create
  vi.spyOn(host, 'create').mockImplementationOnce(async (...args) => {
    const result = await create(...args)
    if (!result.ok) throw new Error(result.refusal.message)
    throw new Error('lost create response')
  })
  const pending = await send(input, ctx)
  expect(pending).toMatchObject({ state: 'waiting', reason: 'lost create response' })
  await host.flushAllStreamedEvents()
  closeTestJournalHostDatabase(dir)
  await openHost()
  const replay = vi.spyOn(host, 'create')
  const result = await send(input, ctx)
  expect(result).toMatchObject({ state: 'delivered', targetAgent: 'claude' })
  expect(replay).not.toHaveBeenCalled()
  expect(store.listRecords()).toHaveLength(2)
  expect(store.listVisibleSessionIds()).toEqual([id])
})

it('returns a waiting follow-up when the user clears its source before delivery', async () => {
  const original = host.currentWork
  let busy = true
  vi.spyOn(host, 'currentWork').mockImplementation((id) => {
    const work = original(id)
    return work && busy ? Object.assign(Object.create(work), { working: () => true }) : work
  })
  expect(await send(input, ctx)).toMatchObject({ state: 'waiting' })
  await store.transitionHandoff(id, (record) => ({
    ...record,
    providerContextBoundary: { operationId: 'clear', afterFence: 1, clearedAt: Date.now() }
  }))
  busy = false
  host.publishWorkChanged(id)
  await vi.waitFor(() =>
    expect(store.getRecord(id)?.chatHandoff).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining('cleared')
    })
  )
  expect(store.listRecords()).toHaveLength(1)
})

it('does not strand the follow-up behind an already returned source card', async () => {
  await host.withChatHandoffSource(id, async (journal) => {
    const card = await journal.queuedMessages.insert({
      messageId: createStructuredAgentSessionOperationId(randomUUID),
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'earlier' }] },
      fingerprint: 'earlier',
      hostInstance: 'fixture-host'
    })
    vi.spyOn(journal.queuedMessages, 'list').mockReturnValue([{ ...card, state: 'returned' }])
  })
  expect(await send(input, ctx)).toMatchObject({ state: 'delivered', targetAgent: 'claude' })
})

it('keeps a pending handoff on eviction and withdraws it before an explicit tab close can wake it', async () => {
  const workFor = host.currentWork
  vi.spyOn(host, 'currentWork').mockImplementation((sid) => {
    const work = workFor(sid)
    return work && Object.assign(Object.create(work), { working: () => true })
  })
  expect(await send(input, ctx)).toMatchObject({ state: 'waiting' })
  await host.close(id, 'evict')
  expect(store.getRecord(id)?.chatHandoff?.state).toBe('waiting')
  await host.setSessionTabVisibility(id, false)
  await host.close(id, 'user-close')
  expect(await read({ sessionId: id }, ctx)).toMatchObject({
    state: 'failed',
    text: input.text,
    reason: expect.stringContaining('closed')
  })
  expect(store.listRecords()).toHaveLength(1)
})

it('closes all three linked segments through the native user-close path and leaves other chats alone', async () => {
  const b = 'claude_middle_segment',
    c = 'codex_final_segment',
    other = 'codex_other_chat'
  const outgoing = (targetSessionId: string, targetAgent: string) => ({
    ...input,
    targetSessionId,
    targetAgent,
    state: 'delivered' as const,
    callerKey: 'fixture-client'
  })
  const segment = (sessionId: string, provider: string, parent?: string): AgentSessionRecord => ({
    ...source,
    sessionId,
    provider,
    lease: { ...source.lease, sessionId },
    ...(parent ? { chatHandoffSourceId: parent } : {})
  })
  await host.flushAllStreamedEvents()
  await seedTestAgentSessionRecordStore(dir, {
    records: [
      { ...source, chatHandoff: outgoing(b, 'claude') },
      { ...segment(b, 'claude', id), chatHandoff: outgoing(c, 'codex') },
      segment(c, 'codex', b),
      segment(other, 'codex')
    ],
    sessionTabs: [
      { tabId: 'root-tab', sessionId: id },
      { tabId: 'other-tab', sessionId: other }
    ]
  })
  await openHost()
  const close = vi.spyOn(host.collaboratorsForTests().lifetime, 'close')
  await host.setSessionTabVisibility(id, false)
  await host.close(id, 'user-close')
  expect(close.mock.calls.map(([sid, cause]) => [sid, cause])).toEqual(
    [id, b, c].map((sid) => [sid, 'user-close'])
  )
  expect(store.listVisibleSessionIds()).toEqual([other])
})

it('refuses changed host ownership and disabled or missing targets without creating a session', async () => {
  await expect(send({ ...input, expectedRuntimeFence: 2 }, ctx)).rejects.toMatchObject({
    refusal: { code: 'agent_session_checkpoint_stale' }
  })
  vi.mocked(detectAgentsOnHost).mockResolvedValueOnce([])
  expect(await send(input, ctx)).toMatchObject({
    state: 'failed',
    text: input.text,
    reason: expect.stringContaining('not detected')
  })
  targetLocation.mockReturnValue({ ...location, workspaceId: 'a-different-workspace' })
  expect(
    await send({ ...input, operationId: createStructuredAgentSessionOperationId(randomUUID) }, ctx)
  ).toMatchObject({ state: 'failed', reason: expect.stringContaining('workspace moved') })
  expect(store.listRecords()).toHaveLength(1)
})

it('takes only bounded, top-level visible text, retaining the source final reply and the follow-up', () => {
  const item = (role: string, text: string, extra = {}): AgentJournalRenderItem =>
    ({
      body: { kind: 'message', role, blocks: [{ type: 'text', text }] },
      ...extra
    }) as AgentJournalRenderItem
  const frozen = freezeChatHandoff(
    source,
    input.text,
    [
      item('assistant', 'x'.repeat(50000)),
      item('reasoning', 'private-thought'),
      item('tool', 'tool-output'),
      item('assistant', 'child-note', { agentId: 'nested' }),
      item('assistant', 'Changed widget.ts to validate the input.')
    ],
    'ask'
  )
  expect(frozen.prompt.length).toBeLessThan(25000)
  expect(frozen.prompt).toContain('Changed widget.ts')
  expect(frozen.prompt).toContain(input.text)
  expect(frozen.prompt).not.toMatch(/private-thought|tool-output|child-note/)
  const targetSessionId = 'claude_opening_fixture'
  const opening = {
    ...item('user', frozen.prompt),
    itemId: agentJournalSubmissionKey(frozen.firstMessageId)
  }
  const next = freezeChatHandoff(
    { ...source, sessionId: targetSessionId, provider: 'claude' },
    'Verify the regression test.',
    [opening, item('assistant', 'Reviewed the new validation.')],
    'ask',
    { ...input, targetSessionId, callerKey: 'fixture-client', state: 'delivered', frozen }
  )
  expect(next.prompt).toContain('Changed widget.ts')
  expect(next.prompt).toContain(input.text)
  expect(next.prompt).toContain('Reviewed the new validation.')
  expect(next.prompt.match(/Current user follow-up:/g)).toHaveLength(1)
  const cleared = freezeChatHandoff(
    source,
    'Check the current change.',
    [
      { ...item('user', 'PRE_CLEAR_PRIVATE'), sequence: 1 },
      { ...opening, sequence: 2 },
      {
        sequence: 3,
        body: {
          kind: 'status',
          text: 'Context cleared',
          contextClear: { operationId: 'clear', afterFence: 1, clearedAt: 1 }
        }
      } as AgentJournalRenderItem,
      { ...item('assistant', 'Only new.ts is relevant now.'), sequence: 4 }
    ],
    'ask'
  )
  expect(cleared.prompt).toContain('Only new.ts')
  expect(cleared.prompt).not.toMatch(/PRE_CLEAR_PRIVATE|widget\.ts/)
})
