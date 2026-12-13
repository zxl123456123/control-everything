import React from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { getUiWeekdayNames } from '@/i18n/weekday-names'
import { getAutomationTemplates, type AutomationTemplate } from './automation-templates'

function templateSchedule(template: AutomationTemplate) {
  const time = template.time
  switch (template.preset) {
    case 'hourly': return translate('auto.components.automations.automation.schedule.label.a95afb7483',
      'Hourly at :{{minute}}', { minute: time?.slice(-2) })
    case 'weekdays': return translate('auto.components.automations.automation.schedule.label.3f1422adc1', 'Weekdays at {{time}}', { time })
    case 'daily': return translate('auto.components.automations.automation.schedule.label.280ccd2701', 'Daily at {{time}}', { time })
    case 'weekly': return translate('auto.components.automations.automation.schedule.label.cc71e252ba',
      '{{day}}s at {{time}}', { day: getUiWeekdayNames()[Number(template.dayOfWeek)], time })
    default: return time
  }
}

type AutomationTemplateEmptyStateProps = {
  onOpenCreate: (template?: AutomationTemplate) => void
}

export function AutomationTemplateEmptyState({
  onOpenCreate
}: AutomationTemplateEmptyStateProps): React.JSX.Element {
  return (
    <div className="mx-auto grid max-w-2xl gap-2 p-4">
      <div className="px-1 pb-1 text-base font-semibold">
        {translate(
          'auto.components.automations.AutomationsPage.d207ab4c25',
          'Start from a template'
        )}
      </div>
      {getAutomationTemplates().map((template) => (
        <button
          key={template.id}
          type="button"
          onClick={() => onOpenCreate(template)}
          className="rounded-lg border border-border/70 bg-background px-4 py-3 text-left transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <div className="flex flex-wrap items-center justify-between gap-1 text-sm font-semibold">
            {template.label}
            <span className="font-normal text-muted-foreground">{templateSchedule(template)}</span>
          </div>
          <div className="mt-1 text-sm text-muted-foreground">
            {template.description}
          </div>
        </button>
      ))}
      <Button
        type="button"
        variant="outline"
        className="mt-1 w-full justify-start"
        onClick={() => onOpenCreate()}
      >
        <Plus className="size-4" />
        {translate('auto.components.automations.scheduleUX.custom', 'Custom automation')}
      </Button>
    </div>
  )
}
