import { useCallback, useEffect, useState } from 'react'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
import {
  MARKDOWN_MAP_FILE,
  MARKDOWN_MAP_COMMIT,
  markdownMapSchema,
  emptyMarkdownMap,
  serializeMarkdownMap,
  type MarkdownMapFile,
  type MapCommitResult
} from '../../../../shared/workspace-markdown-map'

type Draft = { map: MarkdownMapFile; baseline: string }
type Loaded = Draft & { writable: boolean }
const pending = new Map<string, Draft>()
const retained = new Map<string, Draft>()

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
  return Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join('')
}

async function readDraft(client: MarkdownMapClient): Promise<Draft> {
  let bytes: Uint8Array
  try {
    bytes = await client.readBytes(MARKDOWN_MAP_FILE)
  } catch (error) {
    if (error instanceof Error && /(?:^|:\s*)ENOENT:/.test(error.message))
      return { map: emptyMarkdownMap(), baseline: 'missing' }
    throw error
  }
  const map = markdownMapSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  )
  return { map, baseline: await digest(bytes) }
}

export function useMapTopics(client: MarkdownMapClient) {
  const key = client.scopeKey
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [revision, reload] = useState(0)
  const [conflict, setConflict] = useState(false)
  const [backup, setBackup] = useState<Draft | null>(() => retained.get(key) ?? null)
  useEffect(() => {
    let alive = true
    setLoaded(null)
    setError('')
    setConflict(false)
    async function load() {
      const capability = await client
        .call<{ capability: string | null }>('files.markdownMapWriteCapability')
        .catch(() => ({ capability: null }))
      const disk = await readDraft(client)
      if (!alive) return
      const draft = pending.get(key)
      const writable = capability.capability === MARKDOWN_MAP_COMMIT
      if (draft && draft.baseline !== disk.baseline) {
        const expected = await digest(new TextEncoder().encode(serializeMarkdownMap(draft.map)))
        if (!alive) return
        if (expected === disk.baseline && pending.get(key) === draft) {
          pending.delete(key)
          retained.delete(key)
          setBackup(null)
          setLoaded({ ...disk, writable })
          return
        }
        setConflict(true)
      }
      setLoaded({ ...(draft ?? disk), writable })
    }
    void load().catch((e) => {
      if (alive) setError(String(e))
    })
    return () => {
      alive = false
    }
  }, [client, key, revision])
  const edit = useCallback(
    (next: MarkdownMapFile) => {
      if (!loaded?.writable || saving) return
      const draft = { map: next, baseline: loaded.baseline }
      pending.set(key, draft)
      setLoaded({ ...draft, writable: true })
      setError('')
    },
    [loaded, saving, key]
  )
  async function save() {
    if (!loaded?.writable || saving || conflict) return
    const draft = pending.get(key)
    if (!draft) return
    setSaving(true)
    setError('')
    try {
      const res = await client.call<MapCommitResult>('files.commitMarkdownMap', draft)
      if ('digest' in res) {
        if (pending.get(key) === draft) pending.delete(key)
        setLoaded({ ...loaded, baseline: res.digest })
        retained.delete(key)
        setBackup(null)
      } else if (res.status === 'conflict') setConflict(true)
      else
        setError(
          res.status === 'busy'
            ? '另一个窗口正在保存，可稍后重试。若持续占用，请核对锁目录 owner.json，确认进程已退出后再恢复。'
            : res.status === 'unsupported'
              ? '当前宿主无法完整保存归类。'
              : '工作树已变化，请返回原工作树重试。'
        )
    } catch (e) {
      setError(String(e))
    } finally {
      setSaving(false)
    }
  }
  function refresh() {
    const draft = pending.get(key)
    if (draft) {
      retained.set(key, draft)
      setBackup(draft)
      pending.delete(key)
    }
    reload((x) => x + 1)
  }
  return { loaded, edit, save, refresh, backup, error, saving, conflict, dirty: pending.has(key) }
}
