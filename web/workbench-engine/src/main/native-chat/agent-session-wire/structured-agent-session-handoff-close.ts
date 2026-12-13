import { agentSessionScopeKey, type AgentSessionRecord } from '../../../shared/agent-session-record'
import type { AgentSessionRecordStore } from '../../runtime/agent-session-record-store'

function linksSegments(source: AgentSessionRecord, target: AgentSessionRecord): boolean {
  return (
    target.chatHandoffSourceId === source.sessionId &&
    source.chatHandoff?.targetSessionId === target.sessionId &&
    source.chatHandoff.targetAgent === target.provider &&
    agentSessionScopeKey(target.location) === agentSessionScopeKey(source.location)
  )
}

/** A segment has no tab of its own. Only the still-visible, linked root admits a follow-up. */
export function chatHandoffRootVisible(
  store: AgentSessionRecordStore,
  segment: AgentSessionRecord
): boolean {
  let root = segment
  const visited = new Set<string>()
  while (root.chatHandoffSourceId) {
    if (visited.has(root.sessionId)) return false
    visited.add(root.sessionId)
    const parent = store.getRecord(root.chatHandoffSourceId)
    if (!parent || !linksSegments(parent, root)) return false
    root = parent
  }
  return (
    store.getSessionTabId(root.sessionId) !== null || !store.getVisibleSessionTabIndex().present
  )
}

/** Explicit tab closure follows only links proven in both directions in the same workspace.
 * Each source decision shares that segment's close lane; ordinary eviction never enters here. */
export async function closeChatHandoffSegments(
  root: string,
  store: AgentSessionRecordStore,
  close: (id: string, beforeClose: () => Promise<void>) => Promise<void>
): Promise<void> {
  let next: string | undefined = root
  const visited = new Set<string>()
  const errors: unknown[] = []
  while (next && !visited.has(next)) {
    const id: string = next
    visited.add(id)
    next = undefined
    try {
      await close(id, async () => {
        const source = store.getRecord(id)
        const link = source?.chatHandoff
        if (!source || !link) return
        const target = store.getRecord(link.targetSessionId)
        if (target) {
          if (!linksSegments(source, target))
            throw new Error('The host could not verify the linked chat.')
          next = target.sessionId
        } else if (link.state === 'waiting') {
          if (store.isSessionUnreadable(link.targetSessionId))
            throw new Error('The linked chat is unreadable.')
          await store.transitionHandoff(id, (record) => ({
            ...record,
            chatHandoff: {
              ...link,
              state: 'failed',
              reason: 'The chat was closed before the follow-up was sent.'
            }
          }))
        }
      })
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw errors[0]
}
