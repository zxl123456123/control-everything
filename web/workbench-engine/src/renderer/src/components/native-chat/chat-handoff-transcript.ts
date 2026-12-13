import type { AgentJournalRenderItem } from '../../../../shared/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../../../shared/agent-session-journal-item-key'
import {
  truncateOutlinePreview,
  AGENT_SESSION_OUTLINE_PREVIEW_MAX_CHARS
} from '../../../../shared/agent-session-conversation-outline'
import type { NativeChatRailOutlineEntry } from './native-chat-message-rail-items'

export type ChatHandoffFirstMessage = { firstMessageId: string; text: string }

/** The host augments this one submission for the new provider. Readers see the person's original follow-up. */
export function chatHandoffTranscript(
  rows: readonly AgentJournalRenderItem[],
  first: ChatHandoffFirstMessage | undefined
): readonly AgentJournalRenderItem[] {
  if (!first) return rows
  const key = agentJournalSubmissionKey(first.firstMessageId)
  return rows.map((row) =>
    row.itemId === key && row.body.kind === 'message' && row.body.role === 'user'
      ? { ...row, body: { ...row.body, blocks: [{ type: 'text', text: first.text }] } }
      : row
  )
}

export function chatHandoffOutline(
  entries: readonly NativeChatRailOutlineEntry[] | null,
  first: ChatHandoffFirstMessage | undefined
) {
  if (!first || !entries) return entries
  const key = agentJournalSubmissionKey(first.firstMessageId)
  return entries.map((entry) =>
    entry.id === key
      ? {
          ...entry,
          text: truncateOutlinePreview(
            first.text.replace(/\s+/g, ' ').trim(),
            AGENT_SESSION_OUTLINE_PREVIEW_MAX_CHARS
          )
        }
      : entry
  )
}
