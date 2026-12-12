import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowUp,
  CornerDownRight,
  FilePlus2,
  Focus,
  Link2,
  ListRestart,
  Pencil,
  Plus,
  StickyNote,
  Unlink,
  X
} from 'lucide-react'
import type { useMapTopics } from './use-map-topics'
import type { PlacedNode } from './map-graph'
import type { MarkdownMapFile } from '../../../../shared/workspace-markdown-map'

type Topic = MarkdownMapFile['topics'][number]
export const MAP_DRAG_TYPE = 'application/x-workspace-markdown-path'
export type TopicStore = ReturnType<typeof useMapTopics>

export function addToTopic(store: TopicStore, id: string, path: string) {
  const map = store.loaded?.map
  const topic = map?.topics.find((t) => t.id === id)
  if (!map || !topic || !store.loaded?.writable || store.saving || store.conflict) return
  const known = map.targets.find((t) => t.relativePath === path)
  if (known && topic.members.some((m) => m.targetId === known.id)) return
  const target = known ?? { id: crypto.randomUUID(), relativePath: path }
  store.edit({
    ...map,
    targets: known ? map.targets : [...map.targets, target],
    topics: map.topics.map((t) =>
      t !== topic ? t : { ...t, members: [...t.members, { targetId: target.id, note: '' }] }
    )
  })
}

export type MapMenu = { node: PlacedNode; x: number; y: number; trigger: HTMLElement }
export function MapTopics({
  store,
  menu,
  selected,
  paths,
  onClose,
  onFolder,
  onRefresh
}: {
  store: TopicStore
  menu: MapMenu
  selected: string | null
  paths: Set<string>
  onClose: () => void
  onFolder: (path: string) => void
  onRefresh: () => void
}) {
  const { node, trigger } = menu
  const map = store.loaded?.map
  const writable = !!store.loaded?.writable && !store.conflict && !store.saving
  const [mode, setMode] = useState<'menu' | 'create' | 'rename' | 'note' | 'add'>('menu')
  const [value, setValue] = useState('')
  const pop = useRef<HTMLDivElement>(null)
  const topic = map?.topics.find((t) => t.id === node.topicId)
  const member = topic?.members.find((m) => m.targetId === node.targetId)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useLayoutEffect(() => {
    const el = pop.current!
    const r = el.getBoundingClientRect()
    const bounds = el.closest('.md-map-layout')!.getBoundingClientRect()
    el.style.left = Math.max(5, Math.min(menu.x - bounds.left, bounds.width - r.width - 8)) + 'px'
    el.style.top = Math.max(5, Math.min(menu.y - bounds.top, bounds.height - r.height - 8)) + 'px'
    el.querySelector<HTMLElement>('input,button:not(:disabled)')?.focus({ preventScroll: true })
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !el.contains(e.target) && !trigger.contains(e.target))
        closeRef.current()
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [menu, mode, trigger])
  function changeTopic(change: (t: Topic) => Topic) {
    if (map && topic)
      store.edit({ ...map, topics: map.topics.map((t) => (t.id === topic.id ? change(t) : t)) })
  }
  function action(text: string, icon: ReactNode, perform: () => void, disabled = false) {
    return (
      <button
        key={text}
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          perform()
          onClose()
        }}
      >
        {icon}
        {text}
      </button>
    )
  }
  function field(next: typeof mode, name: string, starting: string, icon: ReactNode) {
    return (
      <button
        role="menuitem"
        disabled={!writable}
        onClick={() => {
          setMode(next)
          setValue(starting)
        }}
      >
        {icon}
        {name}
      </button>
    )
  }
  function reorder(step: number) {
    if (!map || !topic) return
    if (member) {
      const members = topic.members.slice()
      const i = members.indexOf(member)
      members.splice(i + step, 0, ...members.splice(i, 1))
      changeTopic((t) => ({ ...t, members }))
    } else {
      const topics = map.topics.slice(),
        i = topics.indexOf(topic)
      topics.splice(i + step, 0, ...topics.splice(i, 1))
      store.edit({ ...map, topics })
    }
  }
  const fieldLabel = mode === 'create' ? '新主题' : mode === 'rename' ? '主题名称' : '用途备注'
  return (
    <div
      role="menu"
      aria-label={node.label + '的操作'}
      ref={pop}
      className="md-map-menu"
      style={{ left: menu.x, top: menu.y }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          e.preventDefault()
          onClose()
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const buttons = Array.from(
            pop.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
          )
          if (!buttons.length) return
          const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
          buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
          e.preventDefault()
        }
      }}
    >
      {mode === 'menu' ? (
        <>
          {node.kind === 'root' && (
            <>
              {node.path && action('返回工作树', <CornerDownRight />, () => onFolder(''))}
              {field('create', '新建主题', '', <Plus />)}
              {action('刷新目录', <ListRestart />, onRefresh)}
            </>
          )}
          {node.kind === 'folder' && action('聚焦目录', <Focus />, () => onFolder(node.path!))}
          {node.kind === 'file' && (
            <button
              role="menuitem"
              disabled={!writable || !map?.topics.length}
              onClick={() => setMode('add')}
            >
              <FilePlus2 />
              加入主题
            </button>
          )}
          {node.kind === 'topic' && topic && (
            <>
              {field('rename', '重命名', topic.name, <Pencil />)}
              {action(
                '将所选文档加入主题',
                <FilePlus2 />,
                () => addToTopic(store, topic.id, selected!),
                !writable || !selected || !paths.has(selected)
              )}
            </>
          )}
          {member && topic && map && (
            <>
              {field('note', '编辑用途备注', member.note, <StickyNote />)}
              {node.missing &&
                action(
                  '定位到所选文档',
                  <Link2 />,
                  () => {
                    if (selected)
                      store.edit({
                        ...map,
                        targets: map.targets.map((t) =>
                          t.id === node.targetId ? { ...t, relativePath: selected } : t
                        )
                      })
                  },
                  !writable ||
                    !selected ||
                    !paths.has(selected) ||
                    map.targets.some((t) => t.relativePath === selected)
                )}
              {action(
                '移除引用',
                <Unlink />,
                () => {
                  const topics = map.topics.map((t) =>
                    t.id === topic.id ? { ...t, members: t.members.filter((m) => m !== member) } : t
                  )
                  store.edit({
                    ...map,
                    topics,
                    targets: map.targets.filter((target) =>
                      topics.some((t) => t.members.some((m) => m.targetId === target.id))
                    )
                  })
                },
                !writable
              )}
            </>
          )}
          {topic &&
            map &&
            [-1, 1].map((step) => {
              const index = member ? topic.members.indexOf(member) : map.topics.indexOf(topic)
              const length = member ? topic.members.length : map.topics.length
              return action(
                (step < 0 ? '上移' : '下移') + (member ? '引用' : '主题'),
                step < 0 ? <ArrowUp /> : <ArrowDown />,
                () => reorder(step),
                !writable || index + step < 0 || index + step >= length
              )
            })}
        </>
      ) : mode === 'add' ? (
        map?.topics.map((t) =>
          action(
            t.name,
            <Plus />,
            () => addToTopic(store, t.id, node.path!),
            !writable ||
              t.members.some((m) =>
                map.targets.some(
                  (target) => target.id === m.targetId && target.relativePath === node.path
                )
              )
          )
        )
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!map || !writable || (mode !== 'note' && !value.trim())) return
            if (mode === 'create')
              store.edit({
                ...map,
                topics: [
                  ...map.topics,
                  { id: crypto.randomUUID(), name: value.trim(), members: [] }
                ]
              })
            if (mode === 'rename') changeTopic((t) => ({ ...t, name: value.trim() }))
            if (mode === 'note')
              changeTopic((t) => ({
                ...t,
                members: t.members.map((m) => (m === member ? { ...m, note: value } : m))
              }))
            onClose()
          }}
        >
          <label>
            {fieldLabel}
            <input value={value} onChange={(e) => setValue(e.target.value)} />
          </label>
          <button
            className="md-map-primary"
            disabled={!writable || (mode !== 'note' && !value.trim())}
          >
            {mode === 'create' ? '创建主题' : '确定'}
          </button>
        </form>
      )}
      <button className="md-map-dismiss" aria-label="关闭操作菜单" onClick={onClose}>
        <X />
        关闭
      </button>
    </div>
  )
}
