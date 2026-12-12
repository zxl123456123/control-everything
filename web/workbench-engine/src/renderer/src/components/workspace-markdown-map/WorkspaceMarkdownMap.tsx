import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { FolderGit2, Network, RefreshCw, Save, X } from 'lucide-react'
import type { MarkdownDocument } from '../../../../shared/filesystem-entry-types'
import { openMarkdownMapClient, type MarkdownMapClient } from '@/runtime/markdown-map-client'
import { MapTopics, addToTopic, type MapMenu } from './MapTopics'
import { MapSearch, type FileHit } from './MapSearch'
import { MapPreview, type MapPreviewRequest } from './MapPreview'
import { MapCanvas, homeCamera, type Camera } from './MapCanvas'
import {
  directoryModel,
  fileKey,
  folderKey,
  initialView,
  layoutMap,
  PAGE,
  rootKey,
  topicKey,
  topicModel,
  type PlacedNode,
  type View
} from './map-graph'
import { useMapTopics } from './use-map-topics'
import { PlatformProjectContext } from '@/web/platform-project-context'
import { TaskMaterials, type TaskBookmark } from './TaskMaterials'
import './workspace-markdown-map.css'

type MapMode = 'auto' | 'files' | 'tasks'
type HeaderProps = {
  mode?: MapMode
  client?: MarkdownMapClient
  onMode?: (mode: 'files' | 'tasks') => void
  onClose: () => void
  onRefresh?: () => void
  children?: ReactNode
}
function MapHeader({ mode, client, onMode, onClose, onRefresh, children }: HeaderProps) {
  const exitButton = (
    <button className="md-map-exit" aria-label="返回工作区" title="返回工作区" onClick={onClose}>
      <X size={18} />
    </button>
  )
  return (
    <div className="md-map-bar">
      <div className="md-map-brand">
        <Network size={18} />
        <h1>文档导图</h1>
        {client && (
          <span
            className="md-map-tree"
            title={client.rootPath}
            aria-label={'当前工作树：' + client.treeLabel}
          >
            <FolderGit2 size={14} aria-hidden="true" />
            <span>{client.treeLabel}</span>
          </span>
        )}
      </div>
      {onMode && (
        <nav className="md-map-tabs" aria-label="导图视角">
          <button
            title="查看本树功能及各开发阶段登记的文档"
            aria-pressed={mode !== 'files'}
            onClick={() => onMode('tasks')}
          >
            功能文档
          </button>
          <button
            title="浏览和搜索本树可见的 Markdown 文件与主题"
            aria-pressed={mode === 'files'}
            onClick={() => onMode('files')}
          >
            文件与主题
          </button>
        </nav>
      )}
      {children}
      {onRefresh ? (
        <div className="md-map-actions">
          <button
            className="md-map-exit"
            aria-label="刷新功能索引"
            title="刷新功能索引"
            onClick={onRefresh}
          >
            <RefreshCw size={16} />
          </button>
          {exitButton}
        </div>
      ) : (
        exitButton
      )}
    </div>
  )
}
type Listing = { client: MarkdownMapClient; documents: MarkdownDocument[] }
const views = new Map<string, { view: View; camera: Camera }>()
function LoadedMap({
  listing,
  onClose,
  active,
  searchHost,
  refresh
}: {
  listing: Listing
  onClose: () => void
  active: boolean
  searchHost: HTMLElement | null
  refresh: () => void
}) {
  const { client, documents } = listing
  const model = useMemo(() => directoryModel(documents), [documents])
  const saved = views.get(client.scopeKey)
  const restored = saved && model.folders.has(saved.view.folder) ? saved : undefined
  const [view, setView] = useState(restored?.view ?? initialView)
  const [camera, setCamera] = useState(restored?.camera ?? homeCamera)
  const [selected, select] = useState<{ key: string; path: string } | null>(null)
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const [menu, setMenu] = useState<MapMenu | null>(null)
  const [preview, setPreview] = useState<MapPreviewRequest | null>(null)
  const [searchRevision, setSearchRevision] = useState(0)
  const refreshSearch = useCallback(() => setSearchRevision((n) => n + 1), [])
  const trigger = useRef<HTMLElement | null>(null)
  const beforeRead = useRef<Camera | null>(null)
  const store = useMapTopics(client)
  const map = store.loaded?.map
  const topics = useMemo(() => topicModel(map, model.paths), [map, model])
  const treeLabel = [client.treeLabel, client.detachedHead].filter(Boolean).join(' · ')
  const graph = useMemo(
    () => layoutMap(model, topics, treeLabel, view),
    [model, topics, treeLabel, view]
  )
  useEffect(() => {
    views.set(client.scopeKey, { view, camera: beforeRead.current ?? camera })
  }, [client.scopeKey, view, camera])
  useEffect(() => {
    if (active) return
    setPreview(null)
    setMenu(null)
    if (beforeRead.current) {
      setCamera(beforeRead.current)
      beforeRead.current = null
    }
  }, [active])
  function dismissMenu() {
    if (menu?.trigger.isConnected) menu.trigger.focus({ preventScroll: true })
    setMenu(null)
  }
  function closePreview() {
    setPreview(null)
    if (beforeRead.current) {
      setCamera(beforeRead.current)
      beforeRead.current = null
    }
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
    else if (selected) setFocusKey(selected.key)
  }
  function open(path: string, key: string, origin: HTMLElement | null, match?: FileHit) {
    if (!preview) beforeRead.current = camera
    trigger.current = origin
    select({ key, path })
    setPreview({ path, match })
  }
  function revealFile(path: string, hit?: FileHit) {
    const parts = path.split('/')
    setView((v) => {
      const toggles = { ...v.toggles },
        limits = { ...v.limits }
      let parent = model.root
      for (let i = 0; i < parts.length; i++) {
        const p = parts.slice(0, i + 1).join('/')
        const key = i === parts.length - 1 ? fileKey(p) : folderKey(p)
        const index = parent.children.findIndex((n) => n.key === key)
        if (index < 0) break
        limits[parent.key] = Math.max(limits[parent.key] ?? PAGE, index + 1)
        if (i < parts.length - 1) toggles[key] = true
        parent = parent.children[index]
      }
      return { folder: '', toggles, limits }
    })
    open(path, fileKey(path), null, hit)
  }
  function selectNode(node: PlacedNode, el: HTMLElement) {
    if (node.kind === 'root') {
      setCamera(homeCamera)
      return
    }
    if (node.kind === 'more') {
      const parent = node.key.slice('more:'.length)
      setView((v) => ({
        ...v,
        limits: { ...v.limits, [parent]: (v.limits[parent] ?? PAGE) + PAGE }
      }))
      return
    }
    if (node.expanded !== undefined) {
      setView((v) => ({ ...v, toggles: { ...v.toggles, [node.key]: !node.expanded } }))
      setFocusKey(node.key)
      return
    }
    if (node.path) open(node.path, node.key, el)
  }
  function folder(path: string) {
    setMenu(null)
    setView((v) => ({ ...v, folder: path }))
    setCamera(homeCamera)
    setFocusKey(rootKey)
  }
  const shown = preview && documents.find((d) => d.relativePath === preview.path)
  return (
    <section
      style={{ display: 'contents' }}
      onKeyDown={(e) => {
        if (e.defaultPrevented) return
        if (e.key === 'Escape' && menu) {
          e.stopPropagation()
          dismissMenu()
        } else if (e.key === 'Escape' && preview) {
          e.stopPropagation()
          closePreview()
        }
      }}
    >
      {searchHost &&
        createPortal(
          <MapSearch
            client={client}
            documents={documents}
            map={map ?? null}
            refresh={searchRevision}
            onFile={revealFile}
            onHit={(hit) => revealFile(hit.path, hit)}
            onTopic={(id) => {
              const i = topics.findIndex((n) => n.key === topicKey(id))
              setView((v) => ({
                ...v,
                folder: '',
                limits: { ...v.limits, topics: Math.max(v.limits.topics ?? PAGE, i + 1) },
                toggles: { ...v.toggles, [topicKey(id)]: true }
              }))
              setFocusKey(topicKey(id))
            }}
          />,
          searchHost
        )}
      <div className="md-map-layout">
        <MapCanvas
          graph={graph}
          camera={camera}
          setCamera={setCamera}
          selected={selected?.key ?? null}
          readingNode={preview ? selected : null}
          title={view.folder || '工作树文件'}
          count={
            view.folder
              ? documents.filter((d) => d.relativePath.startsWith(view.folder + '/')).length
              : documents.length
          }
          onSelect={selectNode}
          onMenu={setMenu}
          onBack={view.folder ? () => folder('') : undefined}
          onDrop={(id, path) => {
            if (model.paths.has(path)) addToTopic(store, id, path)
          }}
          focusKey={focusKey}
          onFocusDone={() => setFocusKey(null)}
        />
        {(store.error || store.conflict || store.dirty || store.backup || !documents.length) && (
          <div className="md-map-feedback">
            {!documents.length && <p>当前工作树没有 Markdown 文档。</p>}
            {store.error && <p role="alert">{store.error}</p>}
            {store.conflict && <p role="alert">其他窗口已修改归类。可重新读取，原草稿将保留。</p>}
            {(store.conflict || (store.error && !store.loaded)) && (
              <button onClick={store.refresh}>重新读取归类</button>
            )}
            {store.backup && (
              <details>
                <summary>上次冲突的草稿</summary>
                <pre>{JSON.stringify(store.backup.map, null, 2)}</pre>
              </details>
            )}
            {store.dirty && (
              <button
                className="md-map-primary"
                disabled={store.saving || store.conflict || !store.loaded?.writable}
                onClick={store.save}
              >
                <Save size={14} />
                {store.saving ? '正在保存…' : '保存归类'}
              </button>
            )}
          </div>
        )}
        {menu && (
          <MapTopics
            key={menu.node.key}
            store={store}
            menu={menu}
            selected={selected?.path ?? null}
            paths={model.paths}
            onClose={dismissMenu}
            onFolder={folder}
            onRefresh={refresh}
          />
        )}
        {preview && shown && (
          <MapPreview
            client={client}
            request={preview}
            document={shown}
            onClose={closePreview}
            onOpenEditor={onClose}
            onStale={refreshSearch}
          />
        )}
      </div>
    </section>
  )
}

function FilePane({
  client,
  active,
  searchHost,
  onClose
}: {
  client: MarkdownMapClient
  active: boolean
  searchHost: HTMLElement | null
  onClose: () => void
}) {
  const [documents, setDocuments] = useState<MarkdownDocument[] | null>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const refresh = () => {
    setDocuments(null)
    setError('')
    setRevision((n) => n + 1)
  }
  useEffect(() => {
    const abort = new AbortController()
    void client
      .list(abort.signal)
      .then((docs) => {
        if (!abort.signal.aborted) setDocuments(docs)
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => abort.abort()
  }, [client, revision])
  if (documents)
    return (
      <LoadedMap
        listing={{ client, documents }}
        onClose={onClose}
        active={active}
        searchHost={searchHost}
        refresh={refresh}
      />
    )
  return (
    <div className="md-map-loading">
      {error ? (
        <p role="alert">
          {error} <button onClick={refresh}>重新加载</button>
        </p>
      ) : (
        <p role="status">正在读取 Markdown 文档…</p>
      )}
    </div>
  )
}

function BoundMap({ client, onClose }: { client: MarkdownMapClient; onClose: () => void }) {
  const [mode, setMode] = useState<MapMode>('auto')
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  const [visitedFiles, setVisitedFiles] = useState(false)
  const [bookmark, setBookmark] = useState<TaskBookmark | null>(null)
  const [searchHost, setSearchHost] = useState<HTMLDivElement | null>(null)
  const unavailable = useCallback((reason: string) => {
    setNotice(reason)
    setVisitedFiles(true)
    setMode('files')
  }, [])
  function choose(next: 'files' | 'tasks') {
    if (next === 'files') setVisitedFiles(true)
    setNotice('')
    setMode(next)
  }
  return (
    <section
      className="md-map-panel"
      aria-label="文档导图"
      onKeyDown={(event) => {
        if (
          mode === 'files' &&
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === 'k'
        ) {
          event.preventDefault()
          searchHost?.querySelector<HTMLInputElement>('input[type=search]')?.focus()
        }
      }}
    >
      <MapHeader
        mode={mode}
        client={client}
        onClose={onClose}
        onMode={choose}
        onRefresh={
          mode === 'files'
            ? undefined
            : () => {
                setBookmark(null)
                setRevision((n) => n + 1)
              }
        }
      >
        <div className="md-map-search-slot" hidden={mode !== 'files'} ref={setSearchHost} />
      </MapHeader>
      {mode !== 'files' && (
        <TaskMaterials
          key={revision}
          client={client}
          bookmark={bookmark}
          setBookmark={setBookmark}
          onUnavailable={mode === 'auto' ? unavailable : undefined}
        />
      )}
      {visitedFiles && (
        <div hidden={mode !== 'files'} style={{ display: 'contents' }}>
          <FilePane
            client={client}
            onClose={onClose}
            active={mode === 'files'}
            searchHost={searchHost}
          />
        </div>
      )}
      {mode === 'files' && notice && (
        <p role="status" className="task-materials-info">
          {notice}
        </p>
      )}
    </section>
  )
}

export default function WorkspaceMarkdownMap({
  worktreeId,
  onClose
}: {
  worktreeId: string
  onClose: () => void
}) {
  const project = useContext(PlatformProjectContext)
  const [client, setClient] = useState<MarkdownMapClient | null>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    setClient(null)
    setError('')
    void openMarkdownMapClient(worktreeId, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) setClient(result)
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => abort.abort()
  }, [worktreeId, revision])
  if (client)
    return (
      <BoundMap
        key={JSON.stringify([client.scopeKey, project?.project.id])}
        client={client}
        onClose={onClose}
      />
    )
  return (
    <section className="md-map-panel" aria-label="文档导图">
      <MapHeader onClose={onClose} />
      <div className="md-map-loading">
        {error ? (
          <p role="alert">
            {error} <button onClick={() => setRevision((n) => n + 1)}>重新加载</button>
          </p>
        ) : (
          <p role="status">正在连接当前工作树…</p>
        )}
      </div>
    </section>
  )
}
