import { FileText, Image, X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { contextFetch } from './remote-context'

const evidenceSchema = z.object({
  delivery_id: z.string(),
  checks: z.array(z.object({
    requirement: z.string(), actual: z.string(),
    status: z.enum(['passed', 'failed', 'unverified']),
    kind: z.enum(['screenshot', 'record']).nullable()
  }))
})
type Check = z.infer<typeof evidenceSchema>['checks'][number]
const labels = { passed: '通过', failed: '失败', unverified: '未验证' }

async function readEvidence(path: string, signal: AbortSignal): Promise<Response> {
  const response = await contextFetch(path, {
    credentials: 'same-origin', cache: 'no-store', headers: { 'X-Session-Client': 'panel' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
  })
  if (!response.ok) throw new Error('无法读取本版证据')
  return response
}

function CheckRow({ check, path, version, onAvailability }: {
  check: Check; path: string; version: string; onAvailability: (available: boolean) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<string>()
  const [unavailable, setUnavailable] = useState(false)
  const isImage = check.kind === 'screenshot'
  const status = unavailable && check.status === 'passed' ? 'unverified' : check.status
  const action = isImage ? '查看截图' : '查看记录'
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let objectUrl: string | undefined
    async function load(): Promise<void> {
      try {
        const response = await readEvidence(path, controller.signal)
        const mime = response.headers.get('Content-Type')?.split(';')[0]?.trim()
        if (mime !== (isImage ? 'image/png' : 'text/plain')) throw new Error('证据格式错误')
        const data = isImage ? await response.blob() : await response.text()
        if (controller.signal.aborted) return
        if (typeof data === 'string') setContent(data)
        else {
          objectUrl = URL.createObjectURL(data)
          setContent(objectUrl)
        }
        setUnavailable(false)
        onAvailability(true)
      } catch {
        if (!controller.signal.aborted) { setUnavailable(true); onAvailability(false) }
      }
    }
    void load()
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [open, path, isImage])
  return <li className="grid min-w-0 gap-1.5 border-t border-border/60 py-3">
    <div className="flex items-baseline justify-between gap-3">
      <h4 className="min-w-0 break-words font-medium">{check.requirement}</h4>
      <span className="platform-evidence-status shrink-0 text-xs font-medium" data-result={status}>{labels[status]}</span>
    </div>
    <p className="break-words text-sm text-muted-foreground">{check.actual}</p>
    {unavailable && <p className="text-sm text-muted-foreground">本版材料读取失败，需重新核实。</p>}
    {check.kind && <Dialog.Root open={open} onOpenChange={(next) => { setContent(undefined); setOpen(next) }}>
      <Dialog.Trigger type="button" className="platform-evidence-link justify-self-start" aria-label={action + ' · ' + check.requirement}>
        {isImage ? <Image size={15} aria-hidden="true" /> : <FileText size={15} aria-hidden="true" />}{action}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content className="platform-evidence-dialog">
          <header className="flex items-start justify-between gap-4">
            <div><Dialog.Description className="text-sm text-muted-foreground">{version} · {isImage ? '截图' : '检查记录'}</Dialog.Description>
              <Dialog.Title className="mt-1 break-words text-xl font-semibold">{check.requirement}</Dialog.Title></div>
            <Dialog.Close type="button" className="platform-workflow-quiet-button" aria-label="关闭证据"><X size={19} /></Dialog.Close>
          </header>
          {unavailable && content === undefined ? <p role="status">无法打开本版材料，请关闭后重试。</p>
            : content === undefined ? <p role="status">正在读取证据…</p>
            : isImage ? <img src={content} alt={check.requirement} className="mx-auto max-h-[72dvh] max-w-full object-contain" onError={() => { setUnavailable(true); setContent(undefined); onAvailability(false) }} />
            : <pre className="min-h-16 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-4 text-sm">{content}</pre>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>}
  </li>
}

export function DeliveryEvidence({ taskId, deliveryId, version, onViewing }: {
  taskId: string; deliveryId: string; version: string; onViewing: (id: string) => void
}): React.JSX.Element {
  const [checks, setChecks] = useState<Check[]>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [missing, setMissing] = useState<Set<number>>(() => new Set())
  const path = `/api/workspace/agent-tasks/${encodeURIComponent(taskId)}/deliveries/${encodeURIComponent(deliveryId)}/evidence`
  useEffect(() => {
    const controller = new AbortController()
    async function load(): Promise<void> {
      try {
        const response = await readEvidence(path, controller.signal)
        const report = evidenceSchema.parse(await response.json())
        if (report.delivery_id !== deliveryId) throw new Error('交付版本已变更')
        if (!controller.signal.aborted) setChecks(report.checks)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    void load()
    return () => controller.abort()
  }, [path, deliveryId, attempt])
  if (failed) return <p role="status">本版证据暂时无法读取。
    <button type="button" className="platform-evidence-link" onClick={() => { setFailed(false); setAttempt(attempt + 1) }}>重试</button></p>
  if (!checks) return <p role="status">正在读取本版验收要求…</p>
  if (!checks.length) return <p className="text-sm text-muted-foreground">本版未记录验收要求或实测证据。</p>
  const results = checks.map((check, index) => missing.has(index) && check.status === 'passed' ? 'unverified' : check.status)
  const rows = checks.map((check, index) => <CheckRow key={index} check={check} path={path + '/' + index}
    version={version} onAvailability={(available) => {
      if (available) onViewing(deliveryId)
      setMissing((prior) => {
        const next = new Set(prior)
        if (available) next.delete(index)
        else next.add(index)
        return next
      })
    }} />)
  // Keep a row mounted when its attachment fails, including its dialog and retry control.
  const gaps = rows.filter((_, index) => checks[index].status !== 'passed')
  const passed = rows.filter((_, index) => checks[index].status === 'passed')
  return <>
    <div className="workflow-evidence-counts" aria-label="本版核验结果">
      {(['passed', 'failed', 'unverified'] as const).map((state) =>
        <span key={state} className="platform-evidence-status" data-result={state}>
          {results.filter((result) => result === state).length} 项{labels[state]}
        </span>)}
    </div>
    {gaps.length > 0 && <ul className="list-none p-0" aria-label="需核对的要求">{gaps}</ul>}
    {passed.length > 0 && <details className="workflow-history" open={checks.length === 1 || missing.size > 0}>
      <summary>{missing.size ? '检查记录 · 部分材料需核实' : '已通过的检查'}</summary>
      <ul className="list-none p-0" aria-label="验收要求与实测结果">{passed}</ul>
    </details>}
  </>
}
