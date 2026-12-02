import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  GitBranch,
  Maximize,
  Minus,
  MoreHorizontal,
  Plus,
  Tag,
  Unlink
} from 'lucide-react'
import { MAP_DRAG_TYPE, type MapMenu } from './MapTopics'
import { type Graph, type PlacedNode } from './map-graph'

export type Camera = { dx: number; dy: number; zoom: number }
export const homeCamera: Camera = { dx: 0, dy: 0, zoom: 1 }
export function MapCanvas({
  graph,
  camera,
  setCamera,
  selected,
  readingNode,
  title,
  count,
  onSelect,
  onMenu,
  onDrop,
  focusKey,
  onFocusDone,
  onBack
}: {
  graph: Graph
  camera: Camera
  setCamera: (value: Camera) => void
  selected: string | null
  readingNode: { key: string } | null
  title: string
  count: number
  onSelect: (node: PlacedNode, trigger: HTMLElement) => void
  onMenu: (menu: MapMenu) => void
  onDrop: (topic: string, path: string) => void
  focusKey: string | null
  onFocusDone: () => void
  onBack?: () => void
}) {
  const stage = useRef<HTMLElement>(null)
  const revealed = useRef<typeof readingNode>(null)
  const localDrag = useRef<{ token: string; path: string } | null>(null)
  const [size, setSize] = useState({ width: 900, height: 650 })
  const drag = useRef<{ x: number; y: number; camera: Camera } | null>(null)
  useLayoutEffect(() => {
    const el = stage.current!
    const measure = () => {
      if (el.clientWidth && el.clientHeight)
        setSize({ width: el.clientWidth, height: el.clientHeight })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const { minX, maxX, minY, maxY } = graph
  const fit = Math.max(
    0.82,
    Math.min(1.12, (size.width - 56) / (maxX - minX), (size.height - 132) / (maxY - minY))
  )
  const scale = camera.zoom * fit
  const centeredX = (size.width - (maxX - minX) * scale) / 2 - minX * scale
  const x = centeredX + camera.dx
  const y = (size.height - (maxY - minY) * scale) / 2 - minY * scale + camera.dy + 5
  function panIntoView(n: PlacedNode) {
    const left = x + n.x * scale
    const cy = y + n.y * scale
    const dx = Math.max(20, Math.min(size.width - 20 - n.width * scale, left)) - left
    const dy = Math.max(76, Math.min(size.height - 70, cy)) - cy
    if (dx || dy) setCamera({ ...camera, dx: camera.dx + dx, dy: camera.dy + dy })
  }
  useLayoutEffect(() => {
    if (!readingNode || revealed.current === readingNode) return
    const el = stage.current!
    const reader = el.parentElement?.querySelector('.md-map-preview')
    if (!reader || getComputedStyle(reader).position === 'absolute') {
      revealed.current = readingNode
      return
    }
    // Wait until the ResizeObserver has measured the side-by-side layout.
    if (size.width !== el.clientWidth || size.height !== el.clientHeight) return
    const node = graph.byKey.get(readingNode.key)
    if (node) {
      revealed.current = readingNode
      panIntoView(node)
    }
  }, [readingNode, size, graph, camera])
  function focus(key: string) {
    const el = stage.current?.querySelector<HTMLButtonElement>(
      '[data-map-node="' + CSS.escape(key) + '"]'
    )
    const n = graph.byKey.get(key)
    if (!el || !n) return
    el.focus({ preventScroll: true })
    if (getComputedStyle(stage.current!).getPropertyValue('--md-outline').trim() === '1')
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    else panIntoView(n)
  }
  useLayoutEffect(() => {
    if (focusKey) {
      focus(focusKey)
      onFocusDone()
    }
  }, [focusKey, graph]) // A queued focus follows the newly materialized branch.
  const zoom = (factor: number) =>
    setCamera({ ...camera, zoom: Math.max(0.6, Math.min(2.2, camera.zoom * factor)) })
  return (
    <section
      className="md-map-stage"
      ref={stage}
      aria-label="资料关系图"
      onPointerDown={(e) => {
        if (
          e.button !== 0 ||
          (e.target as HTMLElement).closest('button') ||
          getComputedStyle(e.currentTarget).getPropertyValue('--md-outline').trim() === '1'
        )
          return
        drag.current = { x: e.clientX, y: e.clientY, camera }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (d)
          setCamera({
            ...d.camera,
            dx: d.camera.dx + e.clientX - d.x,
            dy: d.camera.dy + e.clientY - d.y
          })
      }}
      onLostPointerCapture={() => {
        drag.current = null
      }}
      onPointerUp={() => {
        drag.current = null
      }}
      onKeyDown={(e) => {
        const key = (e.target as HTMLElement).dataset.mapNode
        const n = key && graph.byKey.get(key)
        if (!n) return
        const i = graph.nodes.indexOf(n)
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          const trigger = e.target as HTMLElement,
            r = trigger.getBoundingClientRect()
          onMenu({ node: n, trigger, x: r.left, y: r.bottom })
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp')
          focus(
            graph.nodes[
              Math.max(0, Math.min(i + (e.key === 'ArrowDown' ? 1 : -1), graph.nodes.length - 1))
            ].key
          )
        else if (e.key === 'Home') focus(graph.nodes[0].key)
        else if (e.key === 'End') focus(graph.nodes[graph.nodes.length - 1].key)
        else if (
          (e.key === 'ArrowRight' && n.expanded === false) ||
          (e.key === 'ArrowLeft' && n.expanded)
        )
          onSelect(n, e.target as HTMLElement)
        else if (e.key === 'ArrowRight' && graph.nodes[i + 1]?.parent === n.key)
          focus(graph.nodes[i + 1].key)
        else if (e.key === 'ArrowLeft' && n.parent) focus(n.parent)
        else return
        e.preventDefault()
      }}
    >
      <div className="md-map-caption">
        {onBack && (
          <button onClick={onBack} title="返回工作树" aria-label="返回工作树">
            ‹
          </button>
        )}
        <h2 title={title}>{title}</h2>
        <span>{count} 篇文档</span>
      </div>
      <div
        className="md-map-world"
        style={{ transform: 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')' }}
      >
        <svg className="md-map-edges" aria-hidden="true">
          {graph.edges.map((edge) => (
            <path key={edge.key} data-color={edge.color} d={edge.path} />
          ))}
        </svg>
        {graph.nodes.map((n) => {
          const Icon =
            n.kind === 'root'
              ? GitBranch
              : n.kind === 'folder'
                ? Folder
                : n.kind === 'topic'
                  ? Tag
                  : n.kind === 'more'
                    ? MoreHorizontal
                    : n.missing
                      ? Unlink
                      : FileText
          const label = n.path && n.kind !== 'root' ? n.path : n.label
          return (
            <div
              key={n.key}
              className={'md-map-node md-map-' + n.kind}
              data-color={n.color}
              data-active={selected === n.key || undefined}
              style={
                {
                  left: n.x,
                  top: n.y - 22,
                  width: n.width,
                  '--md-depth': Math.min(4, n.depth)
                } as CSSProperties
              }
              onContextMenu={(e) => {
                if (n.kind === 'more') return
                e.preventDefault()
                onMenu({
                  node: n,
                  x: e.clientX,
                  y: e.clientY,
                  trigger: e.currentTarget.querySelector('button')!
                })
              }}
              onDragOver={(e) => {
                if (
                  n.kind === 'topic' &&
                  localDrag.current &&
                  e.dataTransfer.types.includes(MAP_DRAG_TYPE)
                )
                  e.preventDefault()
              }}
              onDrop={(e) => {
                if (n.kind === 'topic') {
                  e.preventDefault()
                  const source = localDrag.current
                  localDrag.current = null
                  if (source && e.dataTransfer.getData(MAP_DRAG_TYPE) === source.token)
                    onDrop(n.topicId!, source.path)
                }
              }}
            >
              <button
                className="md-map-node-main"
                data-map-node={n.key}
                data-map-path={n.kind === 'file' ? n.path : undefined}
                data-map-folder={n.kind === 'folder' ? n.path : undefined}
                data-map-topic-id={n.kind === 'topic' ? n.topicId : undefined}
                data-map-member={n.kind === 'member' ? n.path : undefined}
                aria-label={n.missing ? label + '，引用已失效' : label}
                aria-expanded={n.expanded}
                aria-current={selected === n.key || undefined}
                aria-disabled={n.missing || undefined}
                title={[label, n.note, n.missing ? '引用已失效' : ''].filter(Boolean).join(' · ')}
                draggable={n.kind === 'file'}
                onDragStart={(e) => {
                  if (n.kind !== 'file' || !n.path) return
                  const token = crypto.randomUUID()
                  localDrag.current = { token, path: n.path }
                  e.dataTransfer.setData(MAP_DRAG_TYPE, token)
                }}
                onDragEnd={() => {
                  localDrag.current = null
                }}
                onClick={(e) => {
                  if (!n.missing) onSelect(n, e.currentTarget)
                }}
              >
                <Icon size={17} />
                <span>
                  {n.label}
                  {!!(n.missing || n.note) && <small>{n.missing ? '引用已失效' : n.note}</small>}
                </span>
                {n.expanded !== undefined && (
                  <>
                    <em>{n.count}</em>
                    {n.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  </>
                )}
              </button>
              {n.kind !== 'more' && (
                <button
                  className="md-map-node-more"
                  aria-label={n.label + '的更多操作'}
                  title="更多操作"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect()
                    onMenu({ node: n, x: r.left, y: r.bottom + 3, trigger: e.currentTarget })
                  }}
                >
                  <MoreHorizontal size={15} />
                </button>
              )}
            </div>
          )
        })}
      </div>
      <div className="md-map-controls">
        <button aria-label="缩小" title="缩小" onClick={() => zoom(1 / 1.15)}>
          <Minus size={15} />
        </button>
        <output>{Math.round(scale * 100)}%</output>
        <button aria-label="放大" title="放大" onClick={() => zoom(1.15)}>
          <Plus size={15} />
        </button>
        <button aria-label="适应画布" title="适应画布" onClick={() => setCamera(homeCamera)}>
          <Maximize size={15} />
        </button>
      </div>
    </section>
  )
}
