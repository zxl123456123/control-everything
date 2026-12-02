// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { MarkdownPreviewBody } from './MarkdownPreviewBody'
import { MarkdownPreviewDocumentEngine } from './markdown-preview-document-engine'
import { renderMarkdownPreviewTree } from './markdown-preview-render-tree'
import { exceedsMarkdownRichModeSizeLimit } from './markdown-rich-size-limit'
import { locateCandidates } from '../workspace-markdown-map/MapSearch'

afterEach(cleanup)
const content = '---\r\ntitle: mapping\r\n---\r\n# 设计\r\n\r\n定位 😀 验收通过，验收通过。\r\n'
function second(source: string) {
  const row = source.slice(0, source.lastIndexOf('验收通过')).split('\n').length
  const matches = locateCandidates(source, new Set([row]), '验收通过').matches
  expect(matches).toHaveLength(2)
  expect(matches[1].start).toBe(source.lastIndexOf('验收通过'))
  return { ...matches[1], id: 'second' }
}
it('marks only the second literal in the ordinary rendered DOM with frontmatter and CRLF', () => {
  const { container } = render(
    <MarkdownPreviewBody content={content} components={{}} sourceHit={second(content)} />
  )
  const mark = container.querySelector('mark[data-map-hit="second"]')
  expect(mark?.textContent).toBe('验收通过')
  expect(mark?.previousSibling?.textContent).toContain('验收通过，')
})
it('marks the correct virtual worker block without changing the cached unmarked block', () => {
  const large = content.replace('定位', ('paragraph '.repeat(24) + '\n\n').repeat(3000) + '定位')
  expect(exceedsMarkdownRichModeSizeLimit(large)).toBe(true)
  const hit = second(large)
  const engine = new MarkdownPreviewDocumentEngine()
  const doc = engine.load(large)
  const block = doc.blocks.find(
    (b) => b.sourceLine !== null && b.sourceLine <= hit.line && b.sourceEndLine! >= hit.line
  )!
  const [marked] = engine.blocks([block.index], hit)
  const { container, rerender } = render(<>{renderMarkdownPreviewTree(marked.tree, {})}</>)
  expect(container.querySelector('mark')?.previousSibling?.textContent).toContain('验收通过，')
  rerender(<>{renderMarkdownPreviewTree(engine.blocks([block.index])[0].tree, {})}</>)
  expect(container.querySelector('mark')).toBeNull()
})
it('does not highlight a matching visible label when the selected range is a hidden URL', () => {
  const text = '[needle](https://example.invalid/needle)'
  const hit = {
    id: 'url',
    start: text.lastIndexOf('needle'),
    end: text.lastIndexOf('needle') + 6,
    line: 1
  }
  const { container } = render(
    <MarkdownPreviewBody content={text} components={{}} sourceHit={hit} />
  )
  expect(container.querySelector('a')?.textContent).toBe('needle')
  expect(container.querySelector('mark')).toBeNull()
})
