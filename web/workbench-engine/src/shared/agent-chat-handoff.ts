/** An execution host that accepts a follow-up for another agent in the current chat. */
export const AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY = 'agent-session.chat-handoff.v1' as const

export type AgentChatHandoffParams = {
  sessionId: string
  operationId: string
  targetAgent: string
  text: string
  expectedRuntimeFence: number
}

/** A delivered handoff links to the target journal, which owns subsequent provider receipts. */
export type AgentChatHandoffState =
  | { state: 'none' }
  | {
      state: 'waiting' | 'delivered' | 'failed'
      operationId: string
      targetAgent: string
      targetSessionId: string
      text: string
      /** Identifies the target opener so the transcript can show the user's original follow-up. */
      firstMessageId?: string
      reason?: string
    }
