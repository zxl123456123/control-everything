import { Sparkles } from 'lucide-react'
import { useState } from 'react'
import type { AutomationDraft } from './AutomationEditorDialog'
import { applyAutomationTemplate } from './use-automation-draft-effects'
import { Button } from '@/components/ui/button'
import { DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { AutomationTemplate } from './automation-templates'
import { translate } from '@/i18n/i18n'

type AutomationEditorDialogHeaderProps = {
  draft: AutomationDraft
  isEditing: boolean
  isCreateMode: boolean
  templateOpen: boolean
  templates: AutomationTemplate[]
  onTemplateOpenChange: (open: boolean) => void
  onApplyTemplate: (template: AutomationTemplate) => void
}

function AutomationTemplateCard({
  template,
  onSelect
}: {
  template: AutomationTemplate
  onSelect: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="rounded-md border border-border/70 bg-background px-3 py-2 text-left shadow-xs transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <div className="text-[11px] font-medium uppercase text-muted-foreground">
        {template.category}
      </div>
      <div className="mt-1 text-sm font-medium">{template.label}</div>
      <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{template.description}</div>
    </button>
  )
}

function getEditorTitle(args: { isEditing: boolean }): string {
  if (args.isEditing) {
    return translate(
      'auto.components.automations.AutomationEditorDialogHeader.17086b48ee',
      'Edit automation'
    )
  }
  return translate(
    'auto.components.automations.AutomationEditorDialogHeader.4133d33862',
    'Create automation'
  )
}

export function AutomationEditorDialogHeader({
  draft,
  isEditing,
  isCreateMode,
  templateOpen,
  templates,
  onTemplateOpenChange,
  onApplyTemplate
}: AutomationEditorDialogHeaderProps): React.JSX.Element {
  const title = getEditorTitle({ isEditing })
  const [candidate, setCandidate] = useState<AutomationTemplate>()
  const next = candidate && applyAutomationTemplate(draft, candidate)
  const fields = next ? [
    draft.name !== next.name && translate('auto.components.automations.scheduleUX.name', 'Name'),
    draft.prompt !== next.prompt && translate('auto.components.automations.scheduleUX.prompt', 'Task'),
    draft.agentId !== next.agentId && translate('auto.components.automations.AutomationEditorDialog.57b722cbba', 'Agent'),
    (draft.time !== next.time || draft.preset !== next.preset || draft.dayOfWeek !== next.dayOfWeek ||
      draft.customSchedule !== next.customSchedule) && translate('auto.components.automations.AutomationEditorDialog.c4b19094c2', 'Schedule'),
    draft.missedRunGraceMinutes !== next.missedRunGraceMinutes &&
      translate('auto.components.automations.AutomationMissedRunGraceField.fc089e5fde', 'Grace period')
  ].filter(Boolean) : []

  return (
    <DialogHeader className="flex-row items-center justify-between gap-3 border-b border-border/50 px-5 py-2.5 pr-12 text-left">
      <DialogTitle className="min-w-0 truncate text-sm font-medium">{title}</DialogTitle>
      {isCreateMode ? (
        <div className="flex shrink-0 items-center gap-2">
          <Popover open={templateOpen} onOpenChange={(open) => { setCandidate(undefined); onTemplateOpenChange(open) }}>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm">
                <Sparkles className="size-4" />
                {translate(
                  'auto.components.automations.AutomationEditorDialogHeader.31f9253920',
                  'Use template'
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="max-h-[75dvh] w-[min(25rem,90vw)] overflow-auto p-3">
              {candidate ? <div className="grid gap-3">
                <strong>{candidate.label}</strong>
                <p className="text-sm text-muted-foreground">
                  {fields.length ? translate('auto.components.automations.scheduleUX.replace', 'Replace these draft fields?') :
                    translate('auto.components.automations.scheduleUX.same', 'Already using these settings.')}
                </p>
                <ul className="flex flex-wrap gap-2">
                  {fields.map((field) => <li key={String(field)} className="rounded-md bg-muted px-2 py-1">{field}</li>)}
                </ul>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" onClick={() => onTemplateOpenChange(false)}>
                    {translate('auto.components.automations.AutomationEditorDialog.fb1896a5e7', 'Cancel')}
                  </Button>
                  {fields.length > 0 && <Button type="button" onClick={() => onApplyTemplate(candidate)}>
                    {translate('auto.components.automations.scheduleUX.confirm', 'Replace fields')}
                  </Button>}
                </div>
              </div> : <div className="grid gap-2">
                {templates.map((template) => (
                  <AutomationTemplateCard
                    key={template.id}
                    template={template}
                    onSelect={() => setCandidate(template)}
                  />
                ))}
              </div>}
            </PopoverContent>
          </Popover>
        </div>
      ) : null}
    </DialogHeader>
  )
}
