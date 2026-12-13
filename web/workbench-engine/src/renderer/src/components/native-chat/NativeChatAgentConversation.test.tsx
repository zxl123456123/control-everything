// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import type {
  AgentChatHandoffParams,
  AgentChatHandoffState
} from '../../../../shared/agent-chat-handoff'
import type { NativeChatComposerHandoff } from './NativeChatAgentConversation'
import { NativeChatAgentConversation } from './NativeChatAgentConversation'
import { chatHandoffTranscript, chatHandoffOutline } from './chat-handoff-transcript'
import { agentJournalSubmissionKey } from '../../../../shared/agent-session-journal-item-key'
import type { AgentJournalRenderItem } from '../../../../shared/agent-session-journal-types'
import { RuntimeRpcCallError } from '@/runtime/runtime-rpc-result'

const host = vi.hoisted(() => ({
  call: vi.fn(),
  sourceSend: vi.fn(),
  available: true,
  capability: 'supported'
}))
vi.mock('@/runtime/structured-agent-session-client', () => ({
  callStructuredAgentSession: host.call
}))
vi.mock('@/runtime/structured-agent-session-host-capability', () => ({
  useStructuredAgentSessionHostCapabilityState: () => host.capability,
  structuredAgentSessionHostKey: () => 'local'
}))
vi.mock('@/hooks/useAgentDetectionTarget', () => ({
  useAgentDetectionTargetForWorktree: () => ({ kind: 'local' })
}))
vi.mock('./use-native-chat-tab-owner', () => ({
  useNativeChatTabOwnerWorktreeId: () => 'test-project'
}))
vi.mock('../tab-bar/use-new-tab-agent-menu-rows', () => ({
  useNewTabAgentMenuRows: () => ({
    state: 'settled',
    rows: [
      { kind: 'chat', agent: 'codex', executionHostId: 'local' },
      ...(host.available ? [{ kind: 'chat', agent: 'claude', executionHostId: 'local' }] : []),
      { kind: 'chat', agent: 'gemini', executionHostId: 'runtime:other' },
      { kind: 'cli', agent: 'opencode', executionHostId: 'local' }
    ]
  })
}))
vi.mock('./native-chat-visual-owner', () => ({
  NativeChatVisualOwnerProvider: ({ children }: { children: ReactNode }) => children
}))
vi.mock('./use-native-chat-file-link-existence', () => ({
  NativeChatFileLinkExistenceProvider: ({ children }: { children: ReactNode }) => children
}))
vi.mock('./native-chat-markdown-image-owner', () => ({
  NativeChatMarkdownImageOwnerProvider: ({ children }: { children: ReactNode }) => children
}))
vi.mock('./use-structured-agent-session-read', () => ({
  useStructuredAgentSessionRead: () => ({
    state: {
      epoch: 'epoch',
      status: 'ready',
      items: [
        {
          itemId: 'old',
          sequence: 1,
          observedAt: 1,
          body: {
            kind: 'message',
            role: 'assistant',
            blocks: [{ type: 'text', text: 'Changed README.md' }]
          }
        }
      ],
      submissions: [],
      hasOlder: false
    },
    olderHistoryGeneration: 0,
    loadingOlder: false,
    loadOlder: vi.fn()
  })
}))
vi.mock('./NativeChatMessageList', () => ({
  NativeChatMessageList: ({
    journalItems
  }: {
    journalItems: Array<{ body: { blocks: Array<{ text: string }> } }>
  }) => <p>{journalItems[0]?.body.blocks[0]?.text}</p>
}))
vi.mock('./NativeChatStructuredSession', () => ({
  NativeChatStructuredSession: ({
    sessionId,
    handoff
  }: {
    sessionId: string
    handoff: NativeChatComposerHandoff
  }) => {
    const [text, setText] = useState('')
    return (
      <>
        {handoff.controls}
        <p>{sessionId}</p>
        <textarea aria-label="追问" value={text} onChange={(e) => setText(e.target.value)} />
        <button
          disabled={!!handoff.blocked}
          onClick={() => {
            if (handoff.send)
              void handoff.send(text, 4).then((ok) => {
                if (ok) setText('')
              })
            else host.sourceSend(text)
          }}
        >
          发送
        </button>
      </>
    )
  }
}))

const pane = {
  sessionId: 'source',
  target: { kind: 'local' as const },
  agent: 'codex',
  tabId: 'tab',
  isVisible: true,
  isFocusedGroup: true
}
let receipts: Map<string, AgentChatHandoffState>
beforeEach(() => {
  sessionStorage.clear()
  receipts = new Map()
  host.available = true
  host.capability = 'supported'
  host.sourceSend.mockClear()
  host.call.mockReset().mockImplementation((_target, method, params: AgentChatHandoffParams) => {
    if (method === 'agentSession.handoffState')
      return Promise.resolve(receipts.get(params.sessionId) ?? { state: 'none' })
    const receipt: AgentChatHandoffState = {
      state: 'waiting',
      operationId: params.operationId,
      targetAgent: params.targetAgent,
      targetSessionId: 'target',
      text: params.text
    }
    receipts.set(params.sessionId, receipt)
    return Promise.resolve(receipt)
  })
})
afterEach(cleanup)

it('shows only the original follow-up for the receipted opener, preserving provider input and later rows', () => {
  const first = { firstMessageId: 'message-1', text: 'Check README.md' }
  const id = agentJournalSubmissionKey(first.firstMessageId)
  const original: AgentJournalRenderItem = {
    itemId: id,
    sequence: 1,
    observedAt: 100,
    revision: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Internal provider handoff context' }]
    }
  }
  const later = { ...original, itemId: 'other' }
  const rows = chatHandoffTranscript([original, later], first)
  expect(rows[0].body).toMatchObject({ blocks: [{ type: 'text', text: first.text }] })
  expect(rows[1]).toBe(later)
  expect(original.body).toMatchObject({ blocks: [{ text: 'Internal provider handoff context' }] })
  expect(
    chatHandoffOutline([{ id, text: 'Internal provider handoff context', hasImages: false }], first)
  ).toEqual([{ id, text: first.text, hasImages: false }])
})
async function chooseClaude() {
  const picker = screen.getByRole('button', { name: 'Message recipient' })
  await waitFor(() => expect(picker).toBeEnabled())
  fireEvent.keyDown(picker, { key: 'ArrowDown' })
  const agent = await screen.findByRole('menuitem', { name: /Claude/ })
  expect(screen.queryByRole('menuitem', { name: /Gemini|OpenCode/i })).toBeNull()
  fireEvent.click(agent)
  expect(picker).toHaveTextContent(/Claude/)
}

it('fixes the receiver at Send, follows the host once, and reopens earlier history in the same tab', async () => {
  const view = render(<NativeChatAgentConversation {...pane} />)
  await chooseClaude()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Check the README change' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(await screen.findByRole('status')).toHaveTextContent(/Queued for Claude/)
  expect(screen.getByRole('status')).toHaveTextContent('Check the README change')
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  const writes = () =>
    host.call.mock.calls.filter(([, method]) => method === 'agentSession.handoff')
  expect(writes()).toHaveLength(1)
  expect(writes()[0][2]).toMatchObject({
    sessionId: 'source',
    targetAgent: 'claude',
    expectedRuntimeFence: 4,
    operationId: expect.stringMatching(/^\d{13}-[a-f\d]{32}$/)
  })
  const queued = receipts.get('source')!
  if (queued.state !== 'waiting') throw new Error('Missing waiting receipt')
  receipts.set('source', { ...queued, state: 'delivered' })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh handoff status' }))
  await screen.findByText('target')
  fireEvent.click(screen.getByRole('button', { name: /Show earlier chat with Codex/ }))
  expect(await screen.findByText('Changed README.md')).toBeVisible()
  view.unmount()
  render(<NativeChatAgentConversation {...pane} />)
  await screen.findByText('target')
  expect(writes()).toHaveLength(1)
  expect(host.sourceSend).not.toHaveBeenCalled()
})

it('holds a draft when the selected host agent disappears', async () => {
  const view = render(<NativeChatAgentConversation {...pane} />)
  await chooseClaude()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep me' } })
  host.available = false
  view.rerender(<NativeChatAgentConversation {...pane} />)
  expect(screen.getByRole('textbox')).toHaveValue('Keep me')
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  expect(host.sourceSend).not.toHaveBeenCalled()
})

it('releases an operation after a typed stale checkpoint and keeps the follow-up editable', async () => {
  const normal = host.call.getMockImplementation()!
  let firstAttempt = true
  host.call.mockImplementation((...args) => {
    if (args[1] === 'agentSession.handoff' && firstAttempt) {
      firstAttempt = false
      throw new RuntimeRpcCallError({
        id: 'rpc',
        ok: false,
        error: {
          code: 'method_error',
          message: 'Stale checkpoint',
          data: {
            refusal: { code: 'agent_session_checkpoint_stale', details: { reason: 'fenceStale' } }
          }
        }
      })
    }
    return normal(...args)
  })
  render(<NativeChatAgentConversation {...pane} />)
  await chooseClaude()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Review this change' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Stale checkpoint')
  expect(screen.getByRole('textbox')).toHaveValue('Review this change')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh handoff status' }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Message recipient' })).toBeEnabled()
  )
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Review this change')
  const writes = host.call.mock.calls.filter(([, method]) => method === 'agentSession.handoff')
  expect(writes[0][2].operationId).not.toBe(writes[1][2].operationId)
  expect(host.sourceSend).not.toHaveBeenCalled()
})

it('replays an uncertain operation with the same target and operation id after remount', async () => {
  const normal = host.call.getMockImplementation()!
  let loseResponse = true
  host.call.mockImplementation((...args) => {
    if (args[1] === 'agentSession.handoff' && loseResponse) {
      loseResponse = false
      return Promise.reject(new Error('connection lost'))
    }
    return normal(...args)
  })
  const view = render(<NativeChatAgentConversation {...pane} />)
  await chooseClaude()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Review' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  await screen.findByRole('alert')
  view.unmount()
  render(<NativeChatAgentConversation {...pane} />)
  const retry = await screen.findByRole('button', { name: /Retry original follow-up to Claude/ })
  await act(async () => {
    fireEvent.click(retry)
  })
  expect(await screen.findByRole('status')).toHaveTextContent('Review')
  const writes = host.call.mock.calls.filter(([, method]) => method === 'agentSession.handoff')
  expect(writes).toHaveLength(2)
  expect(writes[0][2]).toEqual(writes[1][2])
  expect(host.sourceSend).not.toHaveBeenCalled()
})
