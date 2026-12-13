import { useEffect, useMemo, useState } from 'react'
import { readHostAgentLaunchSettings } from '@/components/settings/agent-launch-settings-transport'
import type { AgentLaunchSettings } from '../../../../shared/agent-launch-settings'
import type { RuntimeHostContact } from '../../../../shared/runtime-host-contact'
import type { WorktreeHostConnectionPhase } from '@/lib/worktree-host-connection-phase'

export type ProjectAgentMenuEmptyReason =
  | 'host-unavailable'
  | 'host-unverified'
  | 'inventory-unavailable'
  | 'settings-unavailable'

export function projectAgentMenuConnection(
  contact: RuntimeHostContact | undefined,
  ssh: WorktreeHostConnectionPhase
): 'ready' | 'connecting' | 'host-unavailable' | 'host-unverified' {
  if (
    ssh === 'unavailable' ||
    contact?.verdict === 'refused' ||
    contact?.verdict === 'retired' ||
    (contact?.verdict === 'unverifiable' && contact.reason === 'transport-down')
  ) {
    return 'host-unavailable'
  }
  if (
    ssh === 'connecting' ||
    (contact?.verdict === 'unverifiable' &&
      (contact.reason === 'checking' || contact.reason === 'transport-connecting'))
  ) {
    return 'connecting'
  }
  if (
    ssh === 'unverifiable' ||
    (contact?.verdict === 'unverifiable' && contact.reason === 'probe-failed')
  ) {
    return 'host-unverified'
  }
  return 'ready'
}

/** One settings read per open menu and host connection. A previous open cannot supply its rows. */
export function useProjectAgentLaunchSettings(
  environmentId: string | undefined,
  pairingRevision: number | undefined,
  connection: string,
  open: boolean
): AgentLaunchSettings | null | undefined {
  const request = useMemo(
    () =>
      open && environmentId ? { owner: { environmentId, pairingRevision }, connection } : null,
    [open, environmentId, pairingRevision, connection]
  )
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>
    settings: AgentLaunchSettings | null
  } | null>(null)

  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const settle = (settings: AgentLaunchSettings | null) => {
      if (!controller.signal.aborted) setResult({ request, settings })
    }
    void readHostAgentLaunchSettings(request.owner, controller.signal).then(settle, () =>
      settle(null)
    )
    return () => controller.abort()
  }, [request])

  return result && result.request === request ? result.settings : undefined
}
