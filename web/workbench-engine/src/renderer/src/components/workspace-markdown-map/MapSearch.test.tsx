// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent } from '@testing-library/react'
import { MapSearch, locateCandidates } from './MapSearch'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
afterEach(cleanup)
it('expands a line-only provider result to both verified character hits', async () => {
  const content = '前言\r\n😀中文中文'
  const path = 'docs/check.md'
  const onHit = vi.fn()
  const client = {
    search: vi.fn(async () => ({
      files: [
        {
          relativePath: path,
          matches: [{ line: 2, column: 1, lineContent: '😀中文中文', matchLength: 6 }]
        }
      ]
    })),
    read: vi.fn(async () => content)
  } as unknown as MarkdownMapClient
  render(
    <MapSearch
      client={client}
      documents={[
        { relativePath: path, filePath: '/sample/' + path, basename: 'check.md', name: 'check' }
      ]}
      map={null}
      onHit={onHit}
      onTopic={vi.fn()}
      onFile={vi.fn()}
      refresh={0}
    />
  )
  fireEvent.click(screen.getByText('搜文内'))
  fireEvent.change(screen.getByLabelText('搜索文档'), { target: { value: '中文' } })
  fireEvent.click(await screen.findByText(path))
  fireEvent.click(await screen.findByText('第 2 行，第 5 列'))
  expect(onHit.mock.calls[0][0].hit.start).toBe(content.lastIndexOf('中文'))
  expect(client.read).toHaveBeenCalledTimes(1)
})
it('skips absent and changed lines and preserves literal metacharacters', () => {
  expect(
    locateCandidates('foo\n.*.*', new Set([1, 2, 99]), '.*').matches.map((m) => m.column)
  ).toEqual([1, 3])
})
