// @vitest-environment happy-dom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { AutomationEditorDialogHeader } from './AutomationEditorDialogHeader'
import { AutomationEditorDialogFooter } from './AutomationEditorDialogFooter'
import { AutomationTemplateEmptyState } from './AutomationTemplateEmptyState'
import { getAutomationTemplates } from './automation-templates'
import { applyAutomationTemplate } from './use-automation-draft-effects'
import type { AutomationDraft } from './AutomationEditorDialog'

afterEach(cleanup)

it('prefills templates only when chosen and allows starting with a custom rule', () => {
  const choose = vi.fn()
  render(<AutomationTemplateEmptyState onOpenCreate={choose} />)
  expect(choose).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Weekday repo audit'))
  expect(choose.mock.calls[0][0].preset).toBe('weekdays')
  fireEvent.click(screen.getByText('Custom automation'))
  expect(choose.mock.calls[1]).toEqual([])
})

it('confirms replacement of changed fields, preserves destination, and does not submit on template selection', () => {
  const apply = vi.fn()
  const save = vi.fn()
  const draft = { name: 'My rule', prompt: 'Do not overwrite', customSchedule: '0 9 * * *', preset: 'custom',
    projectId: 'repo', workspaceId: 'main', agentId: 'codex', missedRunGraceMinutes: '720' } as AutomationDraft
  function Header() {
    const [open, setOpen] = useState(false)
    return <Dialog open><DialogContent aria-describedby={undefined}>
      <AutomationEditorDialogHeader draft={draft} isEditing={false} isCreateMode templateOpen={open}
        templates={getAutomationTemplates()} onTemplateOpenChange={setOpen} onApplyTemplate={apply} />
      <AutomationEditorDialogFooter isEditing={false} isSaving={false} canSave hasProjects onOpenChange={vi.fn()} onSave={save} />
    </DialogContent></Dialog>
  }
  render(<Header />)
  expect(screen.getByText('Create and enable')).toBeTruthy()
  const change = () => {
    fireEvent.click(screen.getByText('Use template'))
    fireEvent.click(screen.getByText('Weekday repo audit'))
  }
  change()
  expect(screen.getByText('Schedule')).toBeTruthy()
  const confirm = screen.getByText('Replace fields')
  fireEvent.click(confirm.previousElementSibling!)
  expect(apply).not.toHaveBeenCalled()
  change()
  fireEvent.click(screen.getByText('Replace fields'))
  expect(apply).toHaveBeenCalledOnce()
  expect(save).not.toHaveBeenCalled()
  expect(applyAutomationTemplate(draft, apply.mock.calls[0][0])).toMatchObject({
    projectId: 'repo', workspaceId: 'main', customSchedule: '', preset: 'weekdays', time: '09:00'
  })
  expect(draft.prompt).toBe('Do not overwrite')
})
