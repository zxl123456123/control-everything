import React from 'react'
import { Eye, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import CommentMarkdown from '@/components/sidebar/CommentMarkdown'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { Automation, AutomationRun } from '../../../../shared/automations-types'
import { AutomationRunPageFrame } from './AutomationRunPageFrame'
import { getAutomationRunContent } from './automation-run-content'
import type { AutomationHostCatalogEntry } from './automation-host-catalog-types'
import type { AutomationTargetAvailability } from './automation-target-availability'
import { automationHostRecoveryActions, recoveryActionLabel, type AutomationHostRecoveryAction } from './automation-host-status-descriptors'
import { canRerunAutomationRun } from './automation-run-view-state'
import type { AutomationRunViewState } from './automation-run-view-state'
import type { AutomationRunWorkspaceDisplay } from './automation-run-workspace-display'
import {
  formatAutomationDateTimeWithRelative,
  getAutomationRunStatusLabel,
  getAutomationRunStatusVariant
} from './automation-page-parts'

export function AutomationRunDetailsPage({
  automation,
  run,
  relativeNow,
  workspaceDisplay,
  viewState,
  host,
  onRecover,
  availability,
  canRerun,
  isRerunPending,
  onRerun,
  onOpenWorkspace,
  onBack
}: {
  automation: Automation | null
  run: AutomationRun
  relativeNow: number
  workspaceDisplay: AutomationRunWorkspaceDisplay | null
  viewState: AutomationRunViewState | null
  host?: AutomationHostCatalogEntry | null
  onRecover?: (action: AutomationHostRecoveryAction) => void
  availability?: AutomationTargetAvailability | null
  canRerun: boolean
  isRerunPending: boolean
  onRerun: () => void
  onOpenWorkspace: () => void
  onBack: () => void
}): React.JSX.Element {
  const recoverable = canRerunAutomationRun({ automation, run })
  const ready = canRerun && recoverable && availability?.canRunNow === true
  const recovery = host && automationHostRecoveryActions(host)
  const action = recovery?.authority ?? recovery?.execution
  const content = getAutomationRunContent(run)
  const problem = run.status === 'dispatch_failed' || run.status.startsWith('skipped')
  const blocked = availability && !availability.canRunNow
    ? availability.reason === 'source-auth-needed'
      ? translate('auto.components.automations.scheduleUX.sourceLogin', 'Sign in to the task source account before retrying.')
      : availability.reason === 'ssh-auth-needed'
        ? translate('auto.components.automations.scheduleUX.login', 'Sign in on the execution host before retrying.')
        : availability.reason === 'runtime-unavailable' || availability.reason === 'ssh-unavailable'
          ? translate('auto.components.automations.scheduleUX.offline', 'Reconnect to the execution host first.')
          : availability.message
    : null
  const reason = run.status === 'skipped_needs_interactive_auth'
    ? translate('auto.components.automations.scheduleUX.previousLogin', 'This run was skipped because interactive sign-in was required.')
    : run.status === 'skipped_unavailable'
      ? translate('auto.components.automations.scheduleUX.unavailableReason', 'The execution target was unavailable.')
      : run.status === 'skipped_missed'
        ? translate('auto.components.automations.scheduleUX.late', 'The catch-up window has passed.')
        : null
  return (
    <section className="flex min-h-0 flex-1 p-5">
      <AutomationRunPageFrame
        title={automation?.name ?? run.title}
        breadcrumbs={[
          formatAutomationDateTimeWithRelative(run.scheduledFor, relativeNow),
          host?.label ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          workspaceDisplay?.detailLabel ??
            translate('auto.components.automations.AutomationsPage.noWorkspace', 'No workspace')
        ]}
        detail={
          run.outputSnapshot?.truncated
            ? translate(
                'auto.components.automations.AutomationsPage.latestSavedOutput',
                'Latest saved output'
              )
            : null
        }
        statusLabel={getAutomationRunStatusLabel(run.status)}
        statusVariant={getAutomationRunStatusVariant(run.status)}
        actions={
          <>
            {ready ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isRerunPending}
                onClick={onRerun}
              >
                <RefreshCw className={cn('size-3.5', isRerunPending && 'animate-spin')} />
                {translate('auto.components.automations.scheduleUX.rerun', 'Run current rule again')}
              </Button>
            ) : null}
            {problem && !ready && action && onRecover && host &&
              <Button type="button" variant="outline" size="sm" onClick={() => onRecover(action)}>
                {recoveryActionLabel(action)}
              </Button>}
            {/* Why: a disabled button with nothing to open reads as broken; status and content explain the run. */}
            {viewState?.canOpen ? (
              <Button type="button" variant="outline" size="sm" onClick={onOpenWorkspace}>
                <Eye className="size-3.5" />
                {viewState.availability === 'workspace'
                  ? translate('auto.components.automations.scheduleUX.workspace', 'Open workspace')
                  : translate('auto.components.automations.scheduleUX.view', 'View run')}
              </Button>
            ) : null}
          </>
        }
        onBack={onBack}
      >
        {problem && <div role="status" className="mb-4 grid gap-2 text-sm">
          {reason && reason !== blocked && <p className="font-medium">{reason}</p>}
          {run.error && <p className="whitespace-pre-wrap break-words">{run.error}</p>}
          {!ready && <p className="text-muted-foreground">
            {blocked ?? (recoverable || !automation
              ? translate('auto.components.automations.scheduleUX.ruleUnavailable', 'The current rule is unavailable for rerun.')
              : translate('auto.components.automations.scheduleUX.cannotRerun', 'This run cannot be repeated from its history.'))}
          </p>}
        </div>}
        {(!problem || content !== run.error) && <CommentMarkdown
          variant="document"
          content={content}
          className="text-sm leading-relaxed text-foreground"
        />}
      </AutomationRunPageFrame>
    </section>
  )
}
