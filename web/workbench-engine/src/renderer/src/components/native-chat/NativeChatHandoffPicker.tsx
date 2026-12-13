import { ArrowRightLeft, Check, ChevronDown } from 'lucide-react'
import { structuredAgentLabel } from '@/lib/structured-agent-session-launch-label'
import { translatePlatform } from '@/i18n/i18n'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import type { NewTabAgentMenuModel } from '../tab-bar/use-new-tab-agent-menu-rows'
import { parseExecutionHostId } from '../../../../shared/execution-host'
import type { RuntimeClientTarget } from '../../../../shared/runtime-client-target'

export function receiverChoices(
  model: NewTabAgentMenuModel,
  target: RuntimeClientTarget
): string[] {
  if (model.state !== 'settled') return []
  return model.rows.flatMap((row) => {
    const host = parseExecutionHostId(row.executionHostId)
    const sameHost =
      target.kind === 'local'
        ? host?.kind === 'local'
        : host?.kind === 'runtime' && host.environmentId === target.environmentId
    return row.kind === 'chat' && sameHost ? [row.agent] : []
  })
}

export function NativeChatHandoffPicker(props: {
  current: string
  selected: string
  choices: string[]
  message: string | null
  locked: boolean
  onChoose: (value: string) => void
  onOpenChange: (open: boolean) => void
}) {
  return (
    <DropdownMenu onOpenChange={props.onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={translatePlatform('handoffRecipient')}
          disabled={props.locked}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-70"
        >
          <ArrowRightLeft className="size-3.5" aria-hidden />
          {translatePlatform('handoffSendTo', { agent: structuredAgentLabel(props.selected) })}{' '}
          <ChevronDown className="size-3" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {[props.current, ...props.choices.filter((agent) => agent !== props.current)].map(
          (agent) => (
            <DropdownMenuItem key={agent} onSelect={() => props.onChoose(agent)}>
              {structuredAgentLabel(agent)}
              {agent === props.selected && <Check className="ml-auto size-3.5" aria-hidden />}
            </DropdownMenuItem>
          )
        )}
        {props.message && <DropdownMenuItem disabled>{props.message}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
