import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useAgentDetectionTargetForWorktree } from '@/hooks/useAgentDetectionTarget'
import { structuredAgentLabel } from '@/lib/structured-agent-session-launch-label'
import { structuredAgentSessionHostKey } from '@/runtime/structured-agent-session-host-capability'
import { getRuntimeEnvironmentRevision } from '@/runtime/runtime-environment-revision'
import { useAppStore } from '@/store'
import { translatePlatform } from '@/i18n/i18n'
import { useNewTabAgentMenuRows } from '../tab-bar/use-new-tab-agent-menu-rows'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/constants'
import { projectStructuredAgentSessionMessages } from '../../../../shared/structured-agent-session-message-projection'
import { NativeChatFileLinkExistenceProvider } from './use-native-chat-file-link-existence'
import { NativeChatMarkdownImageOwnerProvider } from './native-chat-markdown-image-owner'
import { NativeChatVisualOwnerProvider } from './native-chat-visual-owner'
import { NativeChatStructuredSession } from './NativeChatStructuredSession'
import { NativeChatMessageList } from './NativeChatMessageList'
import { NativeChatHandoffPicker, receiverChoices } from './NativeChatHandoffPicker'
import { useNativeChatHandoff } from './use-native-chat-handoff'
import { useNativeChatTabOwnerWorktreeId } from './use-native-chat-tab-owner'
import { useStructuredAgentSessionRead } from './use-structured-agent-session-read'
import { useNativeChatContextClearFloor } from './use-native-chat-context-clear-floor'
import type { NativeChatStructuredViewProps } from './native-chat-view-types'
import { chatHandoffTranscript, type ChatHandoffFirstMessage } from './chat-handoff-transcript'

type Pane = Omit<NativeChatStructuredViewProps, 'mode'> & { firstMessage?: ChatHandoffFirstMessage }
type Segment = Pick<Pane, 'sessionId' | 'agent' | 'firstMessage'>

function SegmentProviders({ pane, children }: { pane: Pane; children: ReactNode }) {
  return (
    <NativeChatVisualOwnerProvider
      target={pane.target}
      sessionId={pane.sessionId}
      tabId={pane.tabId}
    >
      <NativeChatFileLinkExistenceProvider tabId={pane.tabId}>
        <NativeChatMarkdownImageOwnerProvider
          tabId={pane.tabId}
          isVisible={pane.isVisible}
          sessionId={pane.sessionId}
        >
          {children}
        </NativeChatMarkdownImageOwnerProvider>
      </NativeChatFileLinkExistenceProvider>
    </NativeChatVisualOwnerProvider>
  )
}

function PreviousTranscript({ pane }: { pane: Pane }) {
  const read = useStructuredAgentSessionRead({ ...pane, isViewed: false })
  const state = read.state
  const history = useNativeChatContextClearFloor(state.epoch, state.items)
  const rows = useMemo(
    () => chatHandoffTranscript(history.rows, pane.firstMessage),
    [history.rows, pane.firstMessage]
  )
  const messages = useMemo(
    () => projectStructuredAgentSessionMessages(rows, [], state.submissions),
    [rows, state.submissions]
  )
  if (state.status !== 'ready') {
    return (
      <p role="status">
        {translatePlatform(
          state.status === 'error' ? 'handoffHistoryError' : 'handoffHistoryLoading'
        )}
      </p>
    )
  }
  return (
    <div className="flex h-64 min-h-0 flex-col">
      <NativeChatMessageList
        session={{
          sessionId: pane.sessionId,
          agent: pane.agent,
          messages,
          status: 'ready',
          readPhase: 'ready',
          hasMore: state.hasOlder,
          loadingEarlier: read.loadingOlder,
          loadEarlier: read.loadOlder,
          olderHistoryGeneration: read.olderHistoryGeneration
        }}
        journalItems={rows}
        journalSubmissions={state.submissions}
        isWorking={false}
        expandSignal={false}
      />
    </div>
  )
}

function PreviousSegment({ pane }: { pane: Pane }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="border-b border-border/60">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="px-3 py-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {translatePlatform(expanded ? 'handoffHistoryHide' : 'handoffHistoryShow', {
          agent: structuredAgentLabel(pane.agent)
        })}
      </button>
      {expanded && pane.isVisible && (
        <SegmentProviders pane={pane}>
          <PreviousTranscript pane={pane} />
        </SegmentProviders>
      )}
    </div>
  )
}

export interface NativeChatComposerHandoff {
  controls: ReactNode
  blocked?: string
  send?: (text: string, fence: number) => Promise<boolean>
  refresh: () => void
}

function ProjectSegment({
  pane,
  worktreeId,
  follow
}: {
  pane: Pane
  worktreeId: string
  follow: (next: Segment) => void
}) {
  const handoff = useNativeChatHandoff(pane.target, pane.sessionId, pane.isVisible)
  const [selected, setSelected] = useState(pane.agent)
  const [menuOpen, setMenuOpen] = useState(false)
  const supported = handoff.capability === 'supported'
  const detectionTarget = useAgentDetectionTargetForWorktree(worktreeId)
  const inventory = useNewTabAgentMenuRows(
    worktreeId,
    pane.isVisible && supported && (menuOpen || selected !== pane.agent),
    pane.isVisible && supported ? detectionTarget : undefined,
    'handoff'
  )
  const choices = supported ? receiverChoices(inventory, pane.target) : []
  const receipt = handoff.receipt
  const uncertain = handoff.outstanding
  const waiting = receipt?.state === 'waiting'
  const receiver = waiting ? receipt.targetAgent : (uncertain?.targetAgent ?? selected)
  const changing = receiver !== pane.agent
  const needsRead = supported && receipt === null
  const locked = waiting || !!uncertain || handoff.writing || needsRead

  useEffect(() => {
    if (receipt?.state === 'delivered')
      follow({
        agent: receipt.targetAgent,
        sessionId: receipt.targetSessionId,
        ...(receipt.firstMessageId
          ? { firstMessage: { firstMessageId: receipt.firstMessageId, text: receipt.text } }
          : {})
      })
  }, [follow, receipt])

  const menuMessage =
    handoff.capability === 'unsupported'
      ? translatePlatform('handoffUpgrade')
      : !supported || inventory.state === 'loading'
        ? translatePlatform('handoffChecking')
        : inventory.emptyReason
          ? translatePlatform('handoffInventory')
          : choices.every((agent) => agent === pane.agent)
            ? translatePlatform('handoffNoOther')
            : null
  const blocked = waiting
    ? translatePlatform('handoffWait')
    : uncertain
      ? translatePlatform('handoffConfirm')
      : needsRead
        ? translatePlatform('handoffReading')
        : changing && !choices.includes(receiver)
          ? (menuMessage ?? translatePlatform('handoffUnavailable'))
          : undefined
  const controls = (
    <div className="mx-auto w-full max-w-3xl px-3">
      {waiting && (
        <div role="status" className="rounded-md border border-border px-3 py-2 text-xs">
          <strong>
            {translatePlatform('handoffWaiting', {
              agent: structuredAgentLabel(receipt.targetAgent)
            })}
          </strong>
          <p className="line-clamp-3 whitespace-pre-wrap">{receipt.text}</p>
          {receipt.reason && <p>{receipt.reason}</p>}
        </div>
      )}
      {receipt?.state === 'failed' && (
        <p role="alert" className="text-xs text-destructive">
          {translatePlatform('handoffFailure', {
            agent: structuredAgentLabel(receipt.targetAgent)
          })}{' '}
          {receipt.reason}
          <br />
          {receipt.text}
        </p>
      )}
      {handoff.error && (
        <p role="alert" className="text-xs text-destructive">
          {handoff.error}
        </p>
      )}
      {changing && !locked && blocked && (
        <p role="status" className="text-xs text-muted-foreground">
          {blocked}
        </p>
      )}
      {(waiting || handoff.error || uncertain) && (
        <button
          type="button"
          className="mr-2 text-xs underline"
          onClick={() => {
            void handoff.refresh()
          }}
        >
          {translatePlatform('handoffRefresh')}
        </button>
      )}
      {uncertain && !handoff.writing && !waiting && (
        <button
          type="button"
          className="mr-2 text-xs underline"
          onClick={() => {
            void handoff.send(uncertain.targetAgent, uncertain.text, uncertain.expectedRuntimeFence)
          }}
        >
          {translatePlatform('handoffRetry', {
            agent: structuredAgentLabel(uncertain.targetAgent)
          })}
        </button>
      )}
      <NativeChatHandoffPicker
        current={pane.agent}
        selected={receiver}
        choices={choices}
        locked={locked}
        message={menuMessage}
        onChoose={setSelected}
        onOpenChange={setMenuOpen}
      />
    </div>
  )
  return (
    <NativeChatStructuredSession
      {...pane}
      handoff={{
        controls,
        blocked,
        refresh: handoff.refresh,
        ...(changing ? { send: (text, fence) => handoff.send(receiver, text, fence) } : {})
      }}
    />
  )
}

function ProjectConversation({ pane, worktreeId }: { pane: Pane; worktreeId: string }) {
  const [segments, setSegments] = useState<Segment[]>([
    { agent: pane.agent, sessionId: pane.sessionId }
  ])
  const active = segments[segments.length - 1]!
  const follow = useCallback((next: Segment) => {
    setSegments((items) =>
      items.some((item) => item.sessionId === next.sessionId) ? items : [...items, next]
    )
  }, [])
  const current = { ...pane, ...active }
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {segments.length > 1 && (
        <div className="max-h-[45%] shrink-0 overflow-auto">
          {segments.slice(0, -1).map((segment) => (
            <PreviousSegment key={segment.sessionId} pane={{ ...pane, ...segment }} />
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <SegmentProviders key={active.sessionId} pane={current}>
          <ProjectSegment pane={current} worktreeId={worktreeId} follow={follow} />
        </SegmentProviders>
      </div>
    </div>
  )
}

export function NativeChatAgentConversation(pane: Pane) {
  const owner = useNativeChatTabOwnerWorktreeId(pane.tabId)
  const revision = useAppStore(() =>
    pane.target.kind === 'environment'
      ? getRuntimeEnvironmentRevision(pane.target.environmentId)
      : undefined
  )
  if (!owner || owner === FLOATING_TERMINAL_WORKTREE_ID) {
    return (
      <SegmentProviders pane={pane}>
        <NativeChatStructuredSession {...pane} />
      </SegmentProviders>
    )
  }
  const key = JSON.stringify([
    structuredAgentSessionHostKey(pane.target),
    revision,
    owner,
    pane.sessionId
  ])
  return <ProjectConversation key={key} pane={pane} worktreeId={owner} />
}
