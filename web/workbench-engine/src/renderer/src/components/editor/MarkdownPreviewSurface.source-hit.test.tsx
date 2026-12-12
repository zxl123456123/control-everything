// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createRef, type ComponentProps } from 'react'
import { MarkdownPreviewSurface } from './MarkdownPreviewSurface'
import type { MarkdownSourceHit } from './markdown-preview-source-hit'

vi.mock('./VirtualMarkdownPreviewBody', () => ({
  VirtualMarkdownPreviewBody: ({ sourceHit }: { sourceHit?: MarkdownSourceHit }) => (
    <article>{sourceHit && <mark>{sourceHit.id}</mark>}</article>
  )
}))
afterEach(cleanup)

it('withdraws a character highlight while a failed virtual refresh retains its old document', () => {
  const ref = createRef<HTMLDivElement>()
  const hit = { id: 'old-target', start: 0, end: 4, line: 1 }
  function props(renderedContent: string, refreshing: boolean, refreshError: string | null) {
    return {
      largePreview: true,
      sourceHit: hit,
      foundation: {
        renderedContent,
        bodyRef: ref,
        rootRef: ref,
        searchInstanceRef: { current: null }
      },
      viewport: { setRootRef: vi.fn() },
      reviewActions: {},
      documentSearch: { matches: [] },
      documentState: {
        status: 'ready',
        content: 'line one',
        revision: 1,
        refreshing,
        refreshError,
        document: { blocks: [], toc: [] }
      }
    } as unknown as ComponentProps<typeof MarkdownPreviewSurface>
  }
  const view = render(<MarkdownPreviewSurface {...props('line one', false, null)} />)
  expect(view.container.querySelector('mark')?.textContent).toBe('old-target')
  view.rerender(<MarkdownPreviewSurface {...props('different source', true, 'Worker failed')} />)
  expect(screen.getByRole('alert')).toBeDefined()
  expect(screen.getByRole('article')).toBeDefined()
  expect(view.container.querySelector('mark')).toBeNull()
})
