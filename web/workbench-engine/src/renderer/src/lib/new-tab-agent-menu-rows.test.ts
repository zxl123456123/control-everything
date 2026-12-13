import { expect, it } from 'vitest'
import type { TuiAgent } from '../../../shared/tui-agent'
import { buildNewTabAgentMenuRows, hostChatAnswer } from './new-tab-agent-menu-rows'
import { AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY } from '../../../shared/agent-chat-handoff'
import { STRUCTURED_AGENT_SESSION_CLIENT_LAUNCH_MODE_CAPABILITY } from '../../../shared/protocol-version'
import { WEB_RUNTIME_CLIENT_CAPABILITIES } from '../web/web-runtime-client-capabilities'
import type { AgentLaunchRoutingInput } from './agent-launch-routing'
const disabledTuiAgents: TuiAgent[] = ['pi']
const input = {
  settings: { experimentalNativeChat: true, disabledTuiAgents },
  detectedOnHost: ['claude', 'gemini'] as const,
  chatAgents: ['claude', 'codex', 'pi'] as const,
  hostChatAnswer: () => 'yes' as const
}
it('orders enabled chats, unavailable providers and CLI rows', () => {
  expect(buildNewTabAgentMenuRows(input)).toEqual([
    { kind: 'chat', agent: 'claude' },
    { kind: 'chat-unavailable', agent: 'codex', reason: 'not-installed' },
    { kind: 'cli', agent: 'gemini' }
  ])
})
it.each([true, false])('uses workspace installation for unchosen agents: %s', (installed) => {
  expect(
    buildNewTabAgentMenuRows({
      ...input,
      detectedOnHost: installed ? ['opencode'] : [],
      chatAgents: ['opencode']
    })
  ).toEqual(installed ? [{ kind: 'chat', agent: 'opencode' }] : [])
})

it('lets a web client hand off in an existing project chat using its own host, while its new-tab launch route stays terminal', () => {
  const route: AgentLaunchRoutingInput = {
    agent: 'claude',
    settings: { experimentalNativeChat: false },
    executionHostId: 'runtime:qa',
    hostCapabilities: [
      ...WEB_RUNTIME_CLIENT_CAPABILITIES,
      STRUCTURED_AGENT_SESSION_CLIENT_LAUNCH_MODE_CAPABILITY,
      AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY
    ],
    clientCapabilities: WEB_RUNTIME_CLIENT_CAPABILITIES,
    hostStructuredAgents: ['claude', 'codex']
  }
  expect(hostChatAnswer(route)).toBe('no-chats')
  expect(hostChatAnswer(route, true)).toBe('yes')
  expect(
    hostChatAnswer({ ...route, hostCapabilities: WEB_RUNTIME_CLIENT_CAPABILITIES }, true)
  ).toBe('no-chats')
  expect(hostChatAnswer({ ...route, hostStructuredAgents: ['codex'] }, true)).toBe('not-on-host')
  expect(hostChatAnswer({ ...route, clientCapabilities: [] }, true)).toBe('no-chats')
  expect(hostChatAnswer({ ...route, startsOutsideWorkspaceRoot: true }, true)).toBe('subfolder')
  expect(
    buildNewTabAgentMenuRows({
      ...input,
      existingChat: true,
      settings: route.settings,
      chatAgents: ['claude'],
      detectedOnHost: ['claude'],
      hostChatAnswer: () => hostChatAnswer(route, true)
    })
  ).toEqual([{ kind: 'chat', agent: 'claude' }])
})
