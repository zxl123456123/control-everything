import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, FileText, List, Maximize2, Minimize2, X } from 'lucide-react'
import MarkdownPreview from '../editor/MarkdownPreview'
import { useAppStore } from '@/store'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
import type { MarkdownDocument } from '../../../../shared/filesystem-entry-types'
import type { FileHit } from './MapSearch'

export type MapPreviewRequest = { path: string; match?: FileHit }
export function MapReaderFrame({
  path,
  focusKey = path,
  children,
  onClose,
  onOpenEditor,
  onToggleOutline,
  outline,
  meta
}: {
  path: string
  focusKey?: string
  children: ReactNode
  onClose: () => void
  onOpenEditor?: () => void
  onToggleOutline?: () => void
  outline?: boolean
  meta?: ReactNode
}) {
  const [full, setFull] = useState(false)
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    close.current?.focus({ preventScroll: true })
  }, [focusKey])
  useEffect(() => {
    if (!full) return
    const escape = (e: globalThis.KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        (e.target instanceof Element &&
          e.target.closest('.md-map-preview,.md-map-menu,.md-map-results'))
      )
        return
      e.preventDefault()
      e.stopPropagation()
      if (outline && onToggleOutline) onToggleOutline()
      else setFull(false)
      close.current?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [full, outline, onToggleOutline])
  return (
    <aside
      className={'md-map-preview' + (full ? ' md-map-full' : '')}
      aria-label="文档预览"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return
        e.preventDefault()
        e.stopPropagation()
        if (outline && onToggleOutline) onToggleOutline()
        else if (full) setFull(false)
        else onClose()
      }}
    >
      <div className="md-map-preview-bar">
        <FileText size={17} aria-hidden="true" />
        <span className="md-map-reader-path" title={path}>
          {path}
        </span>
        {onToggleOutline && (
          <button
            aria-label="文章目录"
            title="文章目录"
            aria-expanded={!!outline}
            onClick={onToggleOutline}
          >
            <List size={17} />
          </button>
        )}
        {onOpenEditor && (
          <button aria-label="在编辑器打开" title="在编辑器打开" onClick={onOpenEditor}>
            <ExternalLink size={16} />
          </button>
        )}
        <button
          aria-label={full ? '退出全屏' : '全屏阅读'}
          title={full ? '退出全屏' : '全屏阅读'}
          aria-pressed={full}
          onClick={() => setFull(!full)}
        >
          {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
        <button ref={close} onClick={onClose} aria-label="关闭预览" title="关闭预览 (Esc)">
          <X size={18} />
        </button>
      </div>
      {meta}
      {children}
    </aside>
  )
}
export function MapPreview({
  client,
  request,
  document,
  onClose,
  onOpenEditor,
  onStale
}: {
  client: MarkdownMapClient
  request: MapPreviewRequest
  document: MarkdownDocument
  onClose: () => void
  onOpenEditor: () => void
  onStale: () => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const [outline, setOutline] = useState(false)
  const [loaded, setLoaded] = useState<{ request: MapPreviewRequest; content: string } | null>(null)
  const [failure, setFailure] = useState('')
  const [visibleMark, setVisibleMark] = useState(false)
  useEffect(() => {
    const abort = new AbortController()
    setFailure('')
    setLoaded(null)
    setVisibleMark(false)
    void client
      .read(request.path, abort.signal)
      .then((content) => {
        if (abort.signal.aborted) return
        if (request.match && request.match.content !== content) {
          onStale()
          setFailure('文档已变化，搜索结果已刷新，请重新选择。')
          return
        }
        setLoaded({ request, content })
      })
      .catch((e) => {
        if (!abort.signal.aborted) setFailure(String(e))
      })
    return () => abort.abort()
  }, [client, request, onStale])
  const hit = loaded?.request === request ? request.match?.hit : undefined
  useEffect(() => {
    const pane = root.current
    if (!hit || !pane) return
    let prior: HTMLElement | null = null
    function sync() {
      const mark =
        pane?.querySelector<HTMLElement>('mark[data-map-hit="' + CSS.escape(hit!.id) + '"]') ?? null
      if (mark && mark !== prior) mark.scrollIntoView({ block: 'center' })
      prior = mark
      setVisibleMark(!!mark)
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(pane, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-map-hit']
    })
    return () => observer.disconnect()
  }, [hit])
  const env =
    client.context.target.kind === 'environment' ? client.context.target.environmentId : null
  const openEditor = () => {
    const store = useAppStore.getState()
    const fileId = store.openFile(
      {
        filePath: document.filePath,
        relativePath: request.path,
        worktreeId: client.worktreeId,
        runtimeEnvironmentId: env,
        language: 'markdown',
        mode: 'edit'
      },
      { suppressActiveRuntimeFallback: env === null }
    )
    if (hit && loaded?.request === request) {
      const column = hit.start - loaded.content.lastIndexOf('\n', hit.start - 1)
      store.setPendingEditorReveal({
        fileId,
        filePath: document.filePath,
        line: hit.line,
        column,
        matchLength: hit.end - hit.start
      })
    }
    onOpenEditor()
  }
  const content = loaded?.request === request ? loaded.content : null
  const line =
    hit && content !== null
      ? content.slice(content.lastIndexOf('\n', hit.start - 1) + 1, hit.start)
      : ''
  const next = hit && content !== null ? content.indexOf('\n', hit.end) : -1
  return (
    <MapReaderFrame
      path={request.path}
      onClose={onClose}
      onOpenEditor={openEditor}
      outline={outline}
      onToggleOutline={() => setOutline(!outline)}
    >
      <div className="md-map-reader-body" ref={root}>
        {failure ? (
          <p role="alert">{failure}</p>
        ) : content === null ? (
          <p role="status">正在读取原文…</p>
        ) : (
          <>
            {hit && !visibleMark && (
              <div className="md-map-excerpt">
                <span>原文第 {hit.line} 行</span>
                <pre>
                  {line.slice(-100)}
                  <mark>{content.slice(hit.start, hit.end)}</mark>
                  {content.slice(
                    hit.end,
                    Math.min(hit.end + 100, next < 0 ? content.length : next)
                  )}
                </pre>
              </div>
            )}
            <div className="md-map-preview-content">
              <MarkdownPreview
                key={request.path}
                content={content}
                filePath={document.filePath}
                sourceWorktreeId={client.worktreeId}
                sourceRuntimeEnvironmentId={env}
                sourceHit={hit}
                showTableOfContents={outline}
                onCloseTableOfContents={() => setOutline(false)}
                scrollCacheKey={JSON.stringify([env, client.worktreeId, request.path, 'doc-map'])}
              />
            </div>
          </>
        )}
      </div>
    </MapReaderFrame>
  )
}
