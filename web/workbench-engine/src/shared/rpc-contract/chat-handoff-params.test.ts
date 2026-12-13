import { describe, expect, it } from 'vitest'
import { ChatHandoffParams, ChatHandoffStateParams } from './structured-agent-session-params'

const handoff = {
  sessionId: 'codex_chat',
  operationId: '1700000000000-00000000000000000000000000000001',
  expectedRuntimeFence: 1,
  targetAgent: 'claude',
  text: 'Review the change to sample.ts.'
}

describe('in-chat handoff wire parameters', () => {
  it('accepts a fenced text follow-up and a separate read of the source', () => {
    expect(ChatHandoffParams.parse(handoff)).toEqual(handoff)
    expect(ChatHandoffStateParams.parse({ sessionId: handoff.sessionId })).toEqual({
      sessionId: handoff.sessionId
    })
  })

  it.each([
    { worktree: 'other-project' },
    { permissionMode: 'full-access' },
    { targetSessionId: 'claude_unrelated' },
    { expectedRuntimeFence: 0 },
    { operationId: 'not-a-durable-id' },
    { text: '   ' },
    { text: '界'.repeat(100_000) }
  ])('refuses unsupported or malformed fields', (change) => {
    expect(ChatHandoffParams.safeParse({ ...handoff, ...change }).success).toBe(false)
  })
})
