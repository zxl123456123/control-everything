import type { Root, Element, Text } from 'hast'

export type MarkdownSourceHit = {
  id: string
  start: number
  end: number
  line: number
}

// Mark only a source interval whose entire visible text has a provable mapping.
export function markSourceHit(tree: Root, content: string, hit: MarkdownSourceHit): boolean {
  type Parent = Root | Element
  const edits: { parent: Parent; text: Text; start: number; end: number }[] = []
  let covered = hit.start
  function visit(parent: Parent) {
    const parentStart = parent.position?.start.offset
    const parentEnd = parent.position?.end.offset
    if (
      parentStart !== undefined &&
      parentEnd !== undefined &&
      (hit.end <= parentStart || hit.start >= parentEnd)
    )
      return
    // rehype-raw can retain the element's bounds while dropping text leaf positions.
    // Reconstruct only when the full visible run occurs uniquely inside that source element.
    const source =
      parentStart !== undefined && parentEnd !== undefined
        ? content.slice(parentStart, parentEnd)
        : null
    const run = parent.children.map((c) => (c.type === 'text' ? c.value : '')).join('')
    const plain = parent.children.every((c) => c.type === 'text') && run.length > 0
    const base = plain && source !== null ? source.indexOf(run) : -1
    let cursor = base >= 0 && source?.lastIndexOf(run) === base ? parentStart! + base : undefined
    let previousEnd = parentStart
    for (const [i, node] of parent.children.entries()) {
      const left = previousEnd
      previousEnd = node.position?.end.offset
      if (node.type === 'element') {
        visit(node)
        continue
      }
      if (node.type !== 'text') continue
      let from = node.position?.start.offset ?? cursor
      if (from === undefined && left !== undefined && parentEnd !== undefined && node.value) {
        const right = parent.children[i + 1]?.position?.start.offset ?? parentEnd
        const span = content.slice(left, right),
          offset = span.indexOf(node.value)
        if (offset >= 0 && span.lastIndexOf(node.value) === offset) from = left + offset
      }
      const to =
        node.position?.end.offset ?? (from !== undefined ? from + node.value.length : undefined)
      if (cursor !== undefined) cursor += node.value.length
      previousEnd = to
      if (from === undefined || to === undefined || from >= hit.end || to <= hit.start) continue
      if (content.slice(from, to) !== node.value) continue
      const start = Math.max(from, hit.start)
      const end = Math.min(to, hit.end)
      if (start !== covered) continue
      edits.push({ parent, text: node, start: start - from, end: end - from })
      covered = end
    }
  }
  visit(tree)
  if (!edits.length || covered !== hit.end) return false
  for (const { parent, text, start, end } of edits) {
    const index = parent.children.indexOf(text)
    const mark: Element = {
      type: 'element',
      tagName: 'mark',
      properties: { dataMapHit: hit.id },
      children: [{ type: 'text', value: text.value.slice(start, end) }]
    }
    parent.children.splice(index, 1, { type: 'text', value: text.value.slice(0, start) }, mark, {
      type: 'text',
      value: text.value.slice(end)
    })
  }
  return true
}

export function rehypeSourceHit(content: string, hit: MarkdownSourceHit) {
  return (tree: Root) => {
    markSourceHit(tree, content, hit)
  }
}
