import React from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import {
  formatAutomationLastRunCell,
  type AutomationLastRunSnapshot
} from './automation-list-last-run'

export function AutomationListLastRunCell({
  snapshot,
  now
}: {
  snapshot: AutomationLastRunSnapshot
  now: number
}): React.JSX.Element {
  const cell = formatAutomationLastRunCell(snapshot, now)
  const failed = cell.tone === 'failed'
  return (
    <span
      className={cn(
        'inline-flex min-w-0 items-center gap-1.5 truncate',
        failed ? 'text-destructive' : 'text-muted-foreground'
      )}
      title={cell.title}
    >
      {cell.tone !== 'never' ? (
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            failed ? 'bg-destructive' : 'bg-muted-foreground/70'
          )}
          aria-hidden="true"
        />
      ) : null}
      <span className="truncate">
        {cell.tone === 'unknown' && !snapshot.statusLabel
          ? translate('auto.components.automations.scheduleUX.unknown', 'Result unknown')
          : cell.tone === 'never' ? translate('auto.components.automations.scheduleUX.never', 'Not run yet') : cell.text}
      </span>
    </span>
  )
}
