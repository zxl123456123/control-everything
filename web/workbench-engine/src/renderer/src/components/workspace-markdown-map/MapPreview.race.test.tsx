// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
import { MapPreview, type MapPreviewRequest } from './MapPreview'

vi.mock('@/store', () => ({ useAppStore: { getState: vi.fn() } }))
vi.mock('../editor/MarkdownPreview', () => ({
  default: ({ content }: { content: string }) => <article>{content}</article>
}))
afterEach(cleanup)

it('keeps a failed current read visible when a superseded read for the same path replies late', async () => {
  const older = Promise.withResolvers<string>()
  const newer = Promise.withResolvers<string>()
  const read = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
  const client = {
    worktreeId: 'tree',
    context: { target: { kind: 'local' } },
    read
  } as unknown as MarkdownMapClient
  const path = 'docs/same.md'
  const props = {
    client,
    document: { name: 'same', basename: 'same.md', filePath: '/repo/' + path, relativePath: path },
    onClose: vi.fn(),
    onOpenEditor: vi.fn(),
    onStale: vi.fn()
  }
  const request = (id: string): MapPreviewRequest => ({
    path,
    match: { path, content: 'first hit', hit: { id, start: 6, end: 9, line: 1 } }
  })
  const view = render(<MapPreview {...props} request={request('old')} />)
  view.rerender(<MapPreview {...props} request={request('new')} />)
  expect(read.mock.calls[0][1].aborted).toBe(true)
  await act(async () => newer.reject(new Error('current read failed')))
  await act(async () => older.resolve('first hit'))
  expect(screen.getByRole('alert').textContent).toContain('current read failed')
  expect(view.container.querySelector('mark')).toBeNull()
  expect(screen.queryByRole('article')).toBeNull()
  expect(props.onStale).not.toHaveBeenCalled()
})
