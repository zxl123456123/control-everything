// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { FeatureDocumentMap } from './FeatureDocumentMap'
import { coverDocument, groupFeatureStages } from './feature-document-stages'
import type { IndexedTask } from './TaskMaterialsApi'

const task: IndexedTask = {
  id: 'map',
  title: '工作区文档',
  processKind: 'development',
  entryPath: 'README.md',
  currentStepId: 'r2',
  steps: [
    { id: 'r1', stage: 'Review(HL)', attempt: 1 },
    { id: 'design', stage: 'HLPlan', attempt: 2 },
    { id: 'r2', stage: 'Review(HL)', attempt: 2 },
    { id: 'extra', stage: 'polish', attempt: 1, label: '排版' }
  ],
  materials: [
    { id: 'review1', stepId: 'r1', role: 'review', path: 'v1/review.md', verdict: 'REVISE' },
    {
      id: 'review2',
      stepId: 'r2',
      role: 'primary',
      path: 'v2/review.md',
      version: 'H3.1',
      verdict: 'PASS',
      reviewOf: 'plan2'
    },
    { id: 'plan2', stepId: 'design', role: 'plan', path: 'v2/plan.md', version: 'H3.1' }
  ]
}
afterEach(cleanup)

it('aggregates actual steps by process stage and preserves distinct rounds and versions', () => {
  const { stages, current } = groupFeatureStages(task)
  const review = stages.find((stage) => stage.kind === current)!
  expect(stages).toHaveLength(12)
  expect(stages.at(-1)?.title).toBe('排版')
  expect(review.files.map((file) => file.step.attempt)).toEqual([1, 2])
  expect(coverDocument(review, task.currentStepId)).toEqual({
    file: review.files[1],
    confirmed: true
  })
  expect(coverDocument(review, undefined)).toEqual({ file: review.files[0], confirmed: false })
  expect(groupFeatureStages({ ...task, currentStepId: 'removed' }).current).toBeUndefined()
  const ambiguous = { ...review, files: [...review.files, review.files[1]] }
  expect(coverDocument(ambiguous, task.currentStepId)).toEqual({
    file: review.files[0],
    confirmed: false
  })
})

it('preserves only registered stages in an unfamiliar process', () => {
  const custom = groupFeatureStages({ ...task, processKind: 'custom' })
  expect(custom.stages.map((stage) => stage.kind)).toEqual(['Review(HL)', 'HLPlan', 'polish'])
})

it('opens the same scoped material via the graph and card, and returns to the reviewed document', async () => {
  const { container } = render(
    <FeatureDocumentMap
      task={task}
      renderReader={(material, close, related) => (
        <aside aria-label="文档预览">
          <p>{material.path}</p>
          <button onClick={close}>关闭</button>
          <button onClick={() => related(task.materials[2])}>评审对象</button>
        </aside>
      )}
    />
  )
  const map = screen.getByRole('region', { name: '功能文档导图' })
  expect(
    within(map)
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('data-feature-stage'))
  ).toHaveLength(12)
  expect(container.querySelector('[aria-current=step]')?.getAttribute('data-feature-stage')).toBe(
    'Review(HL)'
  )
  const leaf = container.querySelector<HTMLButtonElement>('[data-feature-open="review2"]')!
  fireEvent.click(leaf)
  expect(within(screen.getByLabelText('文档预览')).getByText('v2/review.md')).toBeTruthy()
  fireEvent.click(screen.getByText('关闭'))
  await waitFor(() => expect(document.activeElement).toBe(leaf))
  fireEvent.click(container.querySelector('[data-task-material="review2"]')!)
  expect(within(screen.getByLabelText('文档预览')).getByText('v2/review.md')).toBeTruthy()
  fireEvent.click(screen.getByText('评审对象'))
  expect(within(screen.getByLabelText('文档预览')).getByText('v2/plan.md')).toBeTruthy()
  fireEvent.click(screen.getByText('关闭'))
  await waitFor(() =>
    expect(document.activeElement).toBe(container.querySelector('[data-task-material="plan2"]'))
  )
  fireEvent.click(container.querySelector('[data-feature-stage="Archive"]')!)
  expect(screen.getByText('此阶段暂无登记')).toBeTruthy()
  expect(container.querySelector('[data-feature-open]')).toBeNull()
})
