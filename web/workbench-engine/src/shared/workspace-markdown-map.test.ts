import { describe, expect, it } from 'vitest'
import { emptyMarkdownMap, markdownMapSchema, isMarkdownMapPath } from './workspace-markdown-map'
describe('Markdown map model', () => {
  it('preserves independent notes for a shared file and rejects dangling or repeated members', () => {
    const file = emptyMarkdownMap()
    file.targets.push({ id: 'a', relativePath: 'docs/foo.md' })
    file.topics = ['one', 'two'].map((name) => ({
      id: name,
      name,
      members: [{ targetId: 'a', note: name }]
    }))
    expect(markdownMapSchema.parse(file)).toEqual(file)
    file.topics[0].members.push({ targetId: 'a', note: 'dup' })
    expect(markdownMapSchema.safeParse(file).success).toBe(false)
    file.topics[0].members = [{ targetId: 'missing', note: '' }]
    expect(markdownMapSchema.safeParse(file).success).toBe(false)
  })
  it.each(['/f.md', '../f.md', 'x/../a.md', 'C:/example/document.md', 'x\\f.md', 'file.txt'])(
    'rejects %s',
    (path) => {
      expect(isMarkdownMapPath(path)).toBe(false)
    }
  )
})
