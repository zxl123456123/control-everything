import { expect, it } from 'vitest'
import { directoryModel, initialView, layoutMap, topicModel, PAGE } from './map-graph'
import { emptyMarkdownMap } from '../../../../shared/workspace-markdown-map'
const document = (n: number) => ({
  name: 'doc' + n,
  basename: n + '.md',
  relativePath: 'notes/' + n + '.md',
  filePath: '/a/notes/' + n + '.md'
})
it('limits dense branches and preserves one visible edge per child', () => {
  const model = directoryModel(Array.from({ length: 90 }, (_, i) => document(i)))
  const closed = layoutMap(model, [], 'develop', initialView)
  expect(closed.nodes.map((n) => n.kind)).toEqual(['root', 'folder'])
  const expanded = layoutMap(model, [], 'develop', {
    ...initialView,
    toggles: { 'folder:notes': true }
  })
  expect(expanded.nodes.filter((n) => n.kind === 'file')).toHaveLength(PAGE)
  expect(expanded.nodes.at(-1)?.label).toBe('其余 82 项')
  expect(expanded.edges).toHaveLength(expanded.nodes.length - 1)
})
it('keeps separate node identities for each topic reference and the original file', () => {
  const model = directoryModel([document(0)])
  const map = emptyMarkdownMap()
  map.targets = [{ id: 'target', relativePath: 'notes/0.md' }]
  map.topics = ['one', 'two'].map((id) => ({
    id,
    name: id,
    members: [{ targetId: 'target', note: id }]
  }))
  const graph = layoutMap(model, topicModel(map, model.paths), 'develop', initialView)
  const refs = graph.nodes.filter((n) => n.path === 'notes/0.md')
  expect(new Set(refs.map((n) => n.key)).size).toBe(3)
  expect(refs.filter((n) => n.kind === 'member').every((n) => n.x < 0)).toBe(true)
  expect(refs.find((n) => n.kind === 'file')!.x).toBeGreaterThan(0)
})
