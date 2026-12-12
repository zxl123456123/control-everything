import { useEffect, useMemo, useState } from 'react'
import { Search } from 'lucide-react'
import type { SearchFileResult, SearchResult } from '../../../../shared/code-search-types'
import type { MarkdownDocument } from '../../../../shared/filesystem-entry-types'
import type { MarkdownMapFile } from '../../../../shared/workspace-markdown-map'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
import type { MarkdownSourceHit } from '../editor/markdown-preview-source-hit'

const LIMIT = 1000
export type FileHit = { path: string; content: string; hit: MarkdownSourceHit }
type Located = { start: number; end: number; line: number; column: number; snippet: string }
export function locateCandidates(source: string, rows: Set<number>, query: string) {
  const matches: Located[] = []
  if (!query || /[\r\n]/.test(query)) return { matches, truncated: false }
  let number = 1
  for (let offset = 0; offset <= source.length; number++) {
    let end = source.indexOf('\n', offset)
    if (end < 0) end = source.length
    if (rows.has(number)) {
      const line = source.slice(offset, end).replace(/\r$/, '')
      let index = line.indexOf(query)
      while (index >= 0) {
        if (matches.length === LIMIT) return { matches, truncated: true }
        matches.push({
          start: offset + index,
          end: offset + index + query.length,
          line: number,
          column: index + 1,
          snippet: line.slice(
            Math.max(0, index - 32),
            Math.min(line.length, index + query.length + 32)
          )
        })
        index = line.indexOf(query, index + query.length)
      }
    }
    if (end === source.length) break
    offset = end + 1
  }
  return { matches, truncated: false }
}

function FileMatches({
  file,
  client,
  query,
  onHit
}: {
  file: SearchFileResult
  client: MarkdownMapClient
  query: string
  onHit: (hit: FileHit) => void
}) {
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<{
    content: string
    data: ReturnType<typeof locateCandidates>
  } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const abort = new AbortController()
    setError('')
    setResult(null)
    void client
      .read(file.relativePath, abort.signal)
      .then((content) => {
        if (!abort.signal.aborted)
          setResult({
            content,
            data: locateCandidates(content, new Set(file.matches.map((m) => m.line)), query)
          })
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(String(e))
      })
    return () => abort.abort()
  }, [open, client, file, query])
  return (
    <li>
      <button aria-expanded={open} onClick={() => setOpen(!open)}>
        {file.relativePath}
      </button>
      {open &&
        (error ? (
          <p role="alert">{error}</p>
        ) : !result ? (
          <p role="status">正在核对原文…</p>
        ) : (
          <ul>
            {result.data.matches.map((m) => (
              <li key={m.start}>
                <button
                  onClick={() =>
                    onHit({
                      path: file.relativePath,
                      content: result.content,
                      hit: { id: crypto.randomUUID(), start: m.start, end: m.end, line: m.line }
                    })
                  }
                >
                  <span>
                    第 {m.line} 行，第 {m.column} 列
                  </span>{' '}
                  {m.snippet}
                </button>
              </li>
            ))}
            {!result.data.matches.length && <li>该行内容已变化，请重新搜索。</li>}
            {result.data.truncated && <li>匹配过多，请缩小搜索范围。</li>}
          </ul>
        ))}
    </li>
  )
}

export function MapSearch({
  client,
  documents,
  map,
  onFile,
  onTopic,
  onHit,
  refresh
}: {
  client: MarkdownMapClient
  documents: MarkdownDocument[]
  map: MarkdownMapFile | null
  onFile: (path: string) => void
  onTopic: (id: string) => void
  onHit: (hit: FileHit) => void
  refresh: number
}) {
  const [body, setBody] = useState(false),
    [query, setQuery] = useState('')
  const [show, setShow] = useState(true)
  const [found, setFound] = useState<SearchResult | null>(null),
    [error, setError] = useState('')
  const paths = useMemo(() => new Set(documents.map((d) => d.relativePath)), [documents])
  useEffect(() => {
    const abort = new AbortController()
    setFound(null)
    setError('')
    if (!body || !query) return
    const timer = setTimeout(() => {
      void client
        .search(query, abort.signal)
        .then((r) => {
          if (!abort.signal.aborted) setFound(r)
        })
        .catch((e) => {
          if (!abort.signal.aborted) setError(String(e))
        })
    }, 180)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [body, query, client, refresh])
  const q = query.toLowerCase()
  const names =
    query && !body ? documents.filter((d) => d.relativePath.toLowerCase().includes(q)) : []
  const topics =
    query && !body ? (map?.topics.filter((t) => t.name.toLowerCase().includes(q)) ?? []) : []
  const files = found?.files.filter((f) => paths.has(f.relativePath)) ?? []
  return (
    <section
      className="md-map-search"
      aria-label="导图搜索"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setShow(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && show && query) {
          e.stopPropagation()
          setShow(false)
          e.currentTarget.querySelector('input')?.focus()
        }
      }}
    >
      <div className="md-map-search-bar">
        <Search size={15} aria-hidden="true" />
        <input
          aria-label="搜索文档"
          type="search"
          placeholder={body ? '输入原文中的词' : '文件名、路径或主题'}
          value={query}
          onFocus={() => setShow(true)}
          onChange={(e) => {
            setQuery(e.target.value)
            setShow(true)
          }}
        />
        <button aria-pressed={body} onClick={() => setBody(!body)}>
          搜文内
        </button>
      </div>
      {query && show && (
        <div className="md-map-results" aria-label="搜索结果">
          {body ? (
            error ? (
              <p role="alert">{error}</p>
            ) : !found ? (
              <p role="status">正在搜索…</p>
            ) : (
              <ul>
                {files.map((f) => (
                  <FileMatches
                    key={f.relativePath}
                    file={f}
                    query={query}
                    client={client}
                    onHit={(hit) => {
                      setShow(false)
                      onHit(hit)
                    }}
                  />
                ))}
                {!files.length && <li>没有匹配文档</li>}
                {found.truncated && <li>仅显示部分结果，请缩小搜索范围。</li>}
              </ul>
            )
          ) : (
            <ul>
              {topics.slice(0, LIMIT).map((t) => (
                <li key={t.id}>
                  <button
                    onClick={() => {
                      setShow(false)
                      onTopic(t.id)
                    }}
                  >
                    主题 · {t.name}
                  </button>
                </li>
              ))}
              {names.slice(0, LIMIT).map((d) => (
                <li key={d.relativePath}>
                  <button
                    onClick={() => {
                      setShow(false)
                      onFile(d.relativePath)
                    }}
                  >
                    {d.relativePath}
                  </button>
                </li>
              ))}
              {!names.length && !topics.length && <li>没有匹配文档或主题</li>}
              {(names.length > LIMIT || topics.length > LIMIT) && (
                <li>仅显示部分结果，请缩小搜索范围。</li>
              )}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
