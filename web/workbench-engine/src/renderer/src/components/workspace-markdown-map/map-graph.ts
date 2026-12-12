import type { MarkdownDocument } from '../../../../shared/filesystem-entry-types'
import type { MarkdownMapFile } from '../../../../shared/workspace-markdown-map'

export type NodeKind = 'root' | 'folder' | 'file' | 'topic' | 'member' | 'more'
export type GraphNode = {
  key: string
  kind: NodeKind
  label: string
  path?: string
  topicId?: string
  targetId?: string
  note?: string
  missing?: boolean
  children: GraphNode[]
}
export type PlacedNode = GraphNode & {
  x: number
  y: number
  width: number
  depth: number
  parent?: string
  color: number
  expanded?: boolean
  count: number
}
export type Graph = ReturnType<typeof layoutMap>
export const PAGE = 8
export const rootKey = 'root'
export const folderKey = (path: string) => 'folder:' + path
export const fileKey = (path: string) => 'file:' + path
export const topicKey = (id: string) => 'topic:' + id

export function directoryModel(docs: MarkdownDocument[]) {
  const folders = new Map<string, GraphNode>()
  const root: GraphNode = { key: rootKey, kind: 'root', label: '', children: [] }
  folders.set('', root)
  const paths = new Set<string>()
  for (const doc of docs) {
    paths.add(doc.relativePath)
    let path = ''
    let parent = root
    for (const part of doc.relativePath.split('/').slice(0, -1)) {
      path = path ? path + '/' + part : part
      let folder = folders.get(path)
      if (!folder) {
        folder = { key: folderKey(path), kind: 'folder', path, label: part, children: [] }
        folders.set(path, folder)
        parent.children.push(folder)
      }
      parent = folder
    }
    parent.children.push({
      key: fileKey(doc.relativePath),
      kind: 'file',
      path: doc.relativePath,
      label: doc.basename,
      children: []
    })
  }
  for (const folder of folders.values())
    folder.children.sort(
      (a, b) =>
        Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.label.localeCompare(b.label)
    )
  return { folders, paths, root }
}

export function topicModel(map: MarkdownMapFile | undefined, paths: Set<string>): GraphNode[] {
  if (!map) return []
  const targets = new Map(map.targets.map((target) => [target.id, target]))
  return map.topics.map((topic) => ({
    key: topicKey(topic.id),
    kind: 'topic',
    label: topic.name,
    topicId: topic.id,
    children: topic.members.map((member) => {
      const path = targets.get(member.targetId)!.relativePath
      return {
        key: JSON.stringify(['member', topic.id, member.targetId]),
        kind: 'member',
        path,
        topicId: topic.id,
        targetId: member.targetId,
        note: member.note,
        missing: !paths.has(path),
        label: path.split('/').at(-1)!,
        children: []
      }
    })
  }))
}

export type View = {
  folder: string
  toggles: Record<string, boolean>
  limits: Record<string, number>
}
export const initialView: View = { folder: '', toggles: {}, limits: {} }

export function layoutMap(
  model: ReturnType<typeof directoryModel>,
  topics: GraphNode[],
  name: string,
  view: View
) {
  const root = model.folders.get(view.folder) ?? model.root
  const nodes: PlacedNode[] = []
  const edges: { key: string; path: string; color: number }[] = []
  const rootWidth = 148,
    gap = 36,
    pitch = 55
  const rootNode: PlacedNode = {
    ...root,
    kind: 'root',
    label: root.path || name,
    key: rootKey,
    width: rootWidth,
    x: 0,
    y: 0,
    depth: 0,
    color: 2,
    count: root.children.length
  }
  nodes.push(rootNode)
  function limited(items: GraphNode[], key: string): GraphNode[] {
    const limit = view.limits[key] ?? PAGE
    if (items.length <= limit) return items
    return [
      ...items.slice(0, limit),
      {
        key: 'more:' + key,
        kind: 'more',
        label: '其余 ' + (items.length - limit) + ' 项',
        children: []
      }
    ]
  }
  function side(items: GraphNode[], left: boolean, sideKey: string) {
    let cursor = 0
    const start = nodes.length
    function place(
      item: GraphNode,
      parent: PlacedNode,
      depth: number,
      color: number,
      autoExpand: boolean
    ) {
      const count = item.children.length
      const expandable = item.kind === 'topic' || item.kind === 'folder'
      const expanded = expandable
        ? (view.toggles[item.key] ?? (autoExpand && count <= 4))
        : undefined
      const width = expandable ? 154 : 188
      const n: PlacedNode = {
        ...item,
        parent: parent.key,
        depth,
        color,
        width,
        count,
        expanded,
        x: left ? parent.x - gap - width : parent.x + parent.width + gap,
        y: 0
      }
      nodes.push(n)
      const children = expanded ? limited(item.children, item.key) : []
      if (children.length) {
        const first = cursor
        for (const child of children) place(child, n, depth + 1, color, false)
        n.y = (first + cursor - pitch) / 2
      } else {
        n.y = cursor
        cursor += pitch
      }
    }
    limited(items, sideKey).forEach((item, index) =>
      place(item, rootNode, 1, left ? 3 : index % 3, index < 2 && items.length <= PAGE)
    )
    const center = Math.max(0, cursor - pitch) / 2
    for (const n of nodes.slice(start)) n.y -= center
  }
  side(root.children, false, root.key)
  if (!view.folder) side(topics, true, 'topics')
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  for (const n of nodes.slice(1)) {
    const parent = byKey.get(n.parent!)!
    const left = n.x < parent.x
    const x = left ? parent.x : parent.x + parent.width
    const end = left ? n.x + n.width : n.x
    const mid = (x + end) / 2
    edges.push({
      key: n.key,
      color: n.color,
      path:
        'M ' +
        x +
        ' ' +
        parent.y +
        ' C ' +
        mid +
        ' ' +
        parent.y +
        ', ' +
        mid +
        ' ' +
        n.y +
        ', ' +
        end +
        ' ' +
        n.y
    })
  }
  const minX = Math.min(...nodes.map((n) => n.x)),
    maxX = Math.max(...nodes.map((n) => n.x + n.width))
  const minY = Math.min(...nodes.map((n) => n.y)) - 23,
    maxY = Math.max(...nodes.map((n) => n.y)) + 23
  return { nodes, edges, byKey, minX, maxX, minY, maxY }
}
