import {
  structuredAgentLaunchSupport,
  type AgentLaunchRoutingInput
} from '@/lib/agent-launch-routing'
import {
  STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY as CATALOG,
  STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY
} from '../../../shared/protocol-version'
import { AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY } from '../../../shared/agent-chat-handoff'
import type { GlobalSettings } from '../../../shared/global-settings-types'
import { isNativeChatProviderDisplayedOn } from '../../../shared/native-chat-providers'
import {
  isNativeChatEnabled,
  type NativeChatDefaultSettings
} from '../../../shared/structured-native-chat-launch-route'
import type { ExecutionHostId } from '../../../shared/execution-host'
import type { TuiAgent } from '../../../shared/tui-agent'
import { filterEnabledTuiAgents } from '../../../shared/tui-agent-selection'
import { orderTabLaunchAgents as orderAgents } from '@/components/tab-bar/tab-agent-launch-options'

/** What the workspace's machine says about opening an agent as a chat, installation aside. */
export type HostChatAnswer =
  | 'yes'
  | 'not-yet-known'
  | 'ssh'
  | 'wsl'
  | 'subfolder'
  | 'not-on-host'
  | 'no-chats'

export function hostChatAnswer(
  input: AgentLaunchRoutingInput,
  existingChat = false
): HostChatAnswer {
  const support = structuredAgentLaunchSupport(input)
  if (existingChat) {
    if (!input.hostCapabilities) return 'not-yet-known'
    if (!input.hostCapabilities.includes(AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY)) return 'no-chats'
    if (!input.hostStructuredAgents) return 'not-yet-known'
    if (!input.hostStructuredAgents.includes(input.agent)) return 'not-on-host'
    // The paired web client reads an existing chat but does not choose new-tab launch modes.
    // All host, routing and directory checks precede this one client-only launch refusal.
    if (
      !support.supported &&
      support.blocker === 'client-capability' &&
      input.clientCapabilities?.includes(STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY)
    )
      return 'yes'
  }
  if (support.supported) {
    return 'yes'
  }
  switch (support.blocker) {
    case 'runtime-capability-unknown':
      return 'not-yet-known'
    case 'agent-without-structured-session':
      return !input.hostStructuredAgents && input.hostCapabilities?.includes(CATALOG) !== false
        ? 'not-yet-known'
        : 'not-on-host'
    case 'remote-execution-host':
      return 'ssh'
    case 'project-runtime':
      return 'wsl'
    case 'runtime-capability':
    case 'client-capability':
      return 'no-chats'
    case 'custom-start-directory':
      return 'subfolder'
    case 'reused-terminal':
      return 'yes'
  }
}

export type ChatUnavailableReason =
  | 'check-failed'
  | 'not-installed'
  | 'ssh'
  | 'wsl'
  | 'subfolder'
  | 'not-on-host'

export type NewTabAgentMenuRow = (
  | { kind: 'chat'; agent: TuiAgent }
  | { kind: 'chat-unavailable'; agent: TuiAgent; reason: ChatUnavailableReason }
  | { kind: 'cli'; agent: TuiAgent }
  | { kind: 'terminal'; agent: TuiAgent }
) & { executionHostId?: ExecutionHostId }

export type NewTabAgentMenuSettings = NativeChatDefaultSettings &
  Partial<Pick<GlobalSettings, 'defaultTuiAgent' | 'disabledTuiAgents'>>

export function buildNewTabAgentMenuRows(args: {
  existingChat?: boolean
  settings: NewTabAgentMenuSettings | null | undefined
  /** The agents detected on the workspace's machine. */
  detectedOnHost: readonly TuiAgent[] | null
  /** The agents Orca can open as a chat. */
  chatAgents: readonly TuiAgent[]
  hostChatAnswer: (agent: TuiAgent) => HostChatAnswer
}): NewTabAgentMenuRow[] {
  const { settings } = args
  const defaultAgent = settings?.defaultTuiAgent
  const installed = filterEnabledTuiAgents(args.detectedOnHost ?? [], settings?.disabledTuiAgents)
  if (
    (!args.existingChat && !isNativeChatEnabled(settings)) ||
    args.hostChatAnswer('claude') === 'no-chats'
  ) {
    return orderAgents(defaultAgent, installed).map((agent) => ({ kind: 'terminal', agent }))
  }
  const runnable: TuiAgent[] = []
  const unavailable = new Map<TuiAgent, ChatUnavailableReason>()
  for (const agent of filterEnabledTuiAgents(args.chatAgents, settings?.disabledTuiAgents)) {
    if (!isNativeChatProviderDisplayedOn(settings, agent, args.detectedOnHost)) {
      continue
    }
    const answer = args.hostChatAnswer(agent)
    if (answer === 'yes' && installed.includes(agent)) {
      runnable.push(agent)
    } else {
      unavailable.set(
        agent,
        args.detectedOnHost === null
          ? 'check-failed'
          : answer === 'yes'
            ? 'not-installed'
            : answer === 'not-yet-known'
              ? 'check-failed'
              : answer === 'no-chats'
                ? 'not-on-host'
                : answer
      )
    }
  }
  return [
    ...orderAgents(defaultAgent, runnable).map((agent) => ({ kind: 'chat' as const, agent })),
    ...orderAgents(defaultAgent, [...unavailable.keys()]).map((agent) => ({
      kind: 'chat-unavailable' as const,
      agent,
      reason: unavailable.get(agent) ?? 'not-on-host'
    })),
    ...orderAgents(
      defaultAgent,
      installed.filter((agent) => !runnable.includes(agent))
    ).map((agent) => ({ kind: 'cli' as const, agent }))
  ]
}
