import { translate } from '@/i18n/i18n'
import { getAgentCatalog } from '@/lib/agent-catalog'
import type { ChatUnavailableReason, NewTabAgentMenuRow } from '@/lib/new-tab-agent-menu-rows'
import type { NewTabAgentMenuModel } from './use-new-tab-agent-menu-rows'

export function agentMenuStatusLabel(
  model: Extract<NewTabAgentMenuModel, { state: 'settled' }>
): string {
  switch (model.emptyReason) {
    case 'host-unverified':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.hostUnverified',
        'Couldn’t verify this workspace’s host'
      )
    case 'inventory-unavailable':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.inventoryUnavailable',
        'Couldn’t read the agent list for this workspace'
      )
    case 'settings-unavailable':
      return translate(
        'settings.agents.readFailed',
        'Couldn’t read agent settings. Check the host connection and try again.'
      )
  }
  if (model.emptyReason !== 'host-unavailable' && model.detection.needsServerUpdate) {
    return translate(
      'auto.components.tab.bar.QuickLaunchButton.needsServerUpdate',
      'Update Orca on this server to list this workspace’s agents'
    )
  }
  if (model.emptyReason === 'host-unavailable' || model.detection.detectionFailed) {
    return translate(
      'auto.components.tab.bar.QuickLaunchButton.hostUnreachable',
      'Can’t reach this workspace’s host to list its agents'
    )
  }
  return model.detection.detectedIds?.length
    ? translate('auto.components.tab.bar.QuickLaunchButton.8dea9b5cdf', 'No enabled agents')
    : translate('auto.components.tab.bar.QuickLaunchButton.e518f544b1', 'No agents detected')
}

export function chatUnavailableLabel(reason: ChatUnavailableReason): string {
  switch (reason) {
    case 'check-failed':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.chatCheckFailed',
        'Couldn’t check chat availability'
      )
    case 'not-installed':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.chatNotInstalled',
        'Not installed'
      )
    case 'ssh':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.chatNotOverSsh',
        'No chat over SSH'
      )
    case 'wsl':
      return translate('auto.components.tab.bar.QuickLaunchButton.chatNotInWsl', 'No chat in WSL')
    case 'subfolder':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.chatNotInSubfolder',
        'No chat in a subfolder'
      )
    case 'not-on-host':
      return translate(
        'auto.components.tab.bar.QuickLaunchButton.chatNotOnHost',
        'No chat on this host'
      )
  }
}

export function rowTitle(row: NewTabAgentMenuRow, label: string): string {
  return row.kind === 'chat'
    ? translate(
        'auto.components.tab.bar.QuickLaunchButton.startChat',
        'Start a chat with {{value0}}',
        {
          value0: label
        }
      )
    : translate(
        'auto.components.tab.bar.QuickLaunchButton.ec2adf093e',
        'Launch {{value0}} in a new terminal',
        { value0: label }
      )
}

export function rowLabel(row: NewTabAgentMenuRow): string {
  const label = getAgentCatalog().find((entry) => entry.id === row.agent)?.label ?? row.agent
  return row.kind === 'cli'
    ? `${label} ${translate('auto.components.tab.bar.QuickLaunchButton.cliTag', '(CLI)')}`
    : label
}

export function rowId(row: NewTabAgentMenuRow): string {
  return `${row.kind === 'chat-unavailable' ? 'chat' : row.kind}:${row.agent}`
}
