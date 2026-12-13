import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, Columns2, History } from 'lucide-react'
import { z } from 'zod'
import { readPlatformTaskBrief } from './platform-agent-launch'
import { contextFetch, remoteContext } from './remote-context'
import { CandidateFeedback, FeedbackDrafts } from './CandidateFeedback'
import { postWorkflow } from './workflow-request'

const slots = ['A', 'B'] as const
const slotSchema = z.enum(slots)
const agentSchema = z.enum(['codex', 'claude'])
const candidateSchema = z.object({
  slot: slotSchema, agent: agentSchema, direction: z.string(), detail: z.string(),
  state: z.enum(['pending', 'starting', 'running', 'failed', 'unknown']),
  worktree_id: z.string().nullable(), session_id: z.string().nullable(), can_send: z.boolean()
})
const feedbackSchema = z.object({
  slot: slotSchema, text: z.string(), request_id: z.string(), state: z.string()
})
const comparisonSchema = z.object({
  baseline: z.string(), selected: slotSchema.nullable(), version: z.number().int(),
  candidates: z.array(candidateSchema), feedback: z.array(feedbackSchema)
})
const resultSchema = z.object({ task_id: z.string(), comparison: comparisonSchema.nullable() })
type Slot = typeof slots[number]
type Agent = z.infer<typeof agentSchema>
type Comparison = z.infer<typeof comparisonSchema>
type Direction = { agent: Agent; direction: string }
type CreateRequest = { A: Direction; B: Direction; expected_revision: number; brief_revision: number; client_token: string }
const agentName = { codex: 'Codex', claude: 'Claude Code' }
const runState = { pending: '待启动', starting: '正在启动', running: '已启动', failed: '启动失败', unknown: '启动结果待核实' }
const details: Record<string, string> = {
  agent_disabled: 'Agent 已禁用', agent_unavailable: '此主机无法启动该 Agent 的对话',
  binding_unavailable: '暂时无法读取会话状态', binding_changed: '会话归属已变化',
  launch_unconfirmed: '尚未收到创建回执', failed: '会话执行失败', idle: '空闲', working: '执行中',
  blocked: '受阻', waiting: '等待操作', interrupted: '已中断', unknown: '会话状态待核实'
}
const receipts: Record<string, string> = {
  saved: '已保存', sending: '正在发送', unknown: '送达待核实', refused: '会话拒收',
  input_accepted: '会话已接收', turn_started: '会话已开始处理'
}
const fieldClass = 'platform-workflow-field'
const actionClass = 'platform-workflow-primary-button'
const quietClass = 'platform-workflow-quiet-button'

class WriteRefused extends Error {}

async function write(path: string, body: object, taskId: string, timeoutMs?: number): Promise<void> {
  const response = await postWorkflow(path, body, timeoutMs)
  if (response.status >= 400 && response.status < 500 && response.status !== 408) {
    throw new WriteRefused(response.status === 409 ? '事项或所选方案已变化，请核对后重试。' : '操作未受理（HTTP ' + response.status + '）。')
  }
  if (!response.ok) throw new Error()
  const result = resultSchema.parse(await response.json())
  if (result.task_id !== taskId || !result.comparison) throw new Error()
}

function CreateComparison({ taskId, projectId, path, onCreated }: {
  taskId: string; projectId: string; path: string; onCreated: () => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [directions, setDirections] = useState<Record<Slot, Direction>>({
    A: { agent: 'codex', direction: '' }, B: { agent: 'codex', direction: '' }
  })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const pending = useRef<CreateRequest | null>(null)

  async function create(): Promise<void> {
    if (busy || remoteContext() || slots.some((slot) => !directions[slot].direction.trim())) return
    setBusy(true)
    setMessage('')
    try {
      if (!pending.current) {
        const { item, brief } = await readPlatformTaskBrief(taskId)
        if (item.id !== taskId || item.project_id !== projectId || item.origin !== 'task' ||
          typeof item.revision !== 'number' || typeof brief.revision !== 'number') {
          throw new WriteRefused('事项或执行项目已变化，请重新打开。')
        }
        pending.current = { ...directions, expected_revision: item.revision, brief_revision: brief.revision, client_token: crypto.randomUUID() }
      }
      await write(path, pending.current, taskId)
      onCreated()
    } catch (error) {
      if (error instanceof WriteRefused) pending.current = null
      setMessage(error instanceof WriteRefused ? error.message : pending.current
        ? '创建结果待核实，可重试同一请求。' : '无法读取事项需求，请重试。')
    } finally {
      setBusy(false)
    }
  }
  if (!open) return <button type="button" className={quietClass} onClick={() => setOpen(true)}>试两个方案</button>
  return <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void create() }}>
    <h3 className="font-medium">试两个方案</h3>
    {slots.map((slot) => <fieldset key={slot} className="grid gap-2 rounded-lg border border-border/70 p-3"
      disabled={busy || Boolean(pending.current)}>
      <legend className="px-1 font-medium">方案 {slot}</legend>
      <label>Agent
        <select className={fieldClass} aria-label={'方案 ' + slot + ' 的 Agent'} value={directions[slot].agent}
          onChange={(event) => setDirections({ ...directions, [slot]: { ...directions[slot], agent: agentSchema.parse(event.target.value) } })}>
          <option value="codex">Codex</option><option value="claude">Claude Code</option>
        </select>
      </label>
      <label>尝试方向
        <textarea className={fieldClass} aria-label={'方案 ' + slot + ' 的尝试方向'} value={directions[slot].direction}
          required maxLength={4000} rows={2}
          onChange={(event) => setDirections({ ...directions, [slot]: { ...directions[slot], direction: event.target.value } })} />
      </label>
    </fieldset>)}
    <div className="flex flex-wrap gap-2">
      <button className={actionClass} type="submit" disabled={busy || slots.some((slot) => !directions[slot].direction.trim())}>
        {busy ? '正在登记…' : pending.current ? '重试原创建请求' : '启动 A 和 B'}
      </button>
      {!pending.current && <button className={quietClass} type="button" disabled={busy} onClick={() => setOpen(false)}>收起</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </form>
}

function CandidatePanel({ row, taskId, baseline, chosen, onChoose, selecting, onStart, starting }: {
  row: Comparison['candidates'][number]; taskId: string; baseline: string; chosen: boolean
  onChoose: () => void; selecting: boolean; onStart: () => void; starting?: string
}): React.JSX.Element {
  const { slot, state, worktree_id: tree } = row
  const [preview, setPreview] = useState<'checking' | 'ready' | 'external' | 'waiting' | 'unavailable'>('checking')
  useEffect(() => {
    if (state !== 'running' || !tree) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function probe(): Promise<void> {
      try {
        const r = await contextFetch('/api/workspace/tasks/' + encodeURIComponent(taskId) + '/candidates/' + slot + '/preview-status', {
          credentials: 'same-origin', headers: { 'X-Session-Client': 'panel' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        })
        if (!r.ok) throw new Error()
        const result = await r.json()
        if (!controller.signal.aborted) setPreview(result.ready ? 'ready' : result.externalOnly ? 'external' : 'waiting')
      } catch {
        if (!controller.signal.aborted) setPreview('unavailable')
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void probe(), 10000)
      }
    }
    void probe()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [taskId, slot, state, tree])
  const short = row.direction.trim().split(/[。！？\n：]/u)[0] || row.direction
  const status = details[row.detail] || runState[state]
  return <article aria-label={'方案 ' + slot} className="candidate-panel" data-chosen={chosen}>
    <header><span className="candidate-letter">{slot}</span><span>{agentName[row.agent]}</span>
      <span className="candidate-status" data-state={state} data-activity={row.detail}><i aria-hidden="true" />{status}</span></header>
    <h4>{short.length > 48 ? short.slice(0, 47) + '…' : short}</h4>
    <div className="candidate-actions">
      {state === 'running' && (preview === 'ready' || preview === 'external'
        ? <a className="candidate-preview-link" aria-label={preview === 'external' ? '查看 ' + slot + ' 外部打开入口' : '打开 ' + slot + ' 预览'}
          target="_blank" rel="noopener noreferrer" href={'/candidate-preview/' + encodeURIComponent(taskId) + '/' + slot}>
          {preview === 'external' ? '查看外部打开入口' : '打开预览'} <ArrowUpRight size={15} /></a>
        : <span className="candidate-note">{preview === 'checking' ? '正在查找预览…' : preview === 'waiting' ? '等待网页服务' : '暂时无法检查预览'}</span>)}
      {state === 'pending' && <button className={quietClass} onClick={onStart} disabled={starting === '正在启动…'}>{'启动方案 ' + slot}</button>}
      {(state === 'running' || chosen) && <button className="candidate-choice" aria-label={(chosen ? '已选方案 ' : '选择方案 ') + slot}
        aria-pressed={chosen} disabled={selecting || chosen} onClick={onChoose}>{chosen && <Check size={14} />}{chosen ? '已选' : '选这版'}</button>}
    </div>
    {starting && (state === 'pending' || state === 'starting') && <small role="status">{starting}</small>}
    <details><summary>方案详情</summary><dl><dt>完整方向</dt><dd>{row.direction}</dd>
      <dt>共同基线</dt><dd><code>{baseline}</code></dd>
      {tree && <><dt>工作树</dt><dd><code>{tree}</code></dd></>}
      {row.session_id && <><dt>会话</dt><dd><code>{row.session_id}</code></dd></>}</dl></details>
  </article>
}

export default function TaskCandidateComparison({ taskId, projectId, onComparison, feedbackDrafts, secondary, onUnauthorized }: {
  taskId: string; projectId: string; onComparison?: (id: string) => void
  feedbackDrafts?: FeedbackDrafts; secondary?: boolean; onUnauthorized?: () => void
}): React.JSX.Element {
  const [localDrafts] = useState(() => new FeedbackDrafts())
  const [comparing, setComparing] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const path = '/api/workspace/tasks/' + encodeURIComponent(taskId) + '/candidates'
  const [comparison, setComparison] = useState<Comparison | null>()
  const [readError, setReadError] = useState(false)
  const [actionError, setActionError] = useState('')
  const [selecting, setSelecting] = useState(false)
  const [startStatus, setStartStatus] = useState<Partial<Record<Slot, string>>>({})
  const generation = useRef(0)
  const controller = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    const signal = controller.current?.signal
    if (!signal || signal.aborted) return
    const ticket = ++generation.current
    try {
      const response = await contextFetch(path, {
        credentials: 'same-origin', headers: { 'X-Session-Client': 'panel' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
      })
      if (response.status === 401 || response.status === 403) onUnauthorized?.()
      if (!response.ok) throw new Error()
      const result = resultSchema.parse(await response.json())
      if (result.task_id !== taskId) throw new Error()
      if (!signal.aborted && ticket === generation.current) {
        setComparison(result.comparison)
        if (result.comparison) onComparison?.(taskId)
        setReadError(false)
      }
    } catch {
      if (!signal.aborted && ticket === generation.current) setReadError(true)
    }
  }, [path, taskId, onComparison, onUnauthorized])

  useEffect(() => {
    const active = new AbortController()
    controller.current = active
    let timer: ReturnType<typeof setTimeout>
    async function poll(): Promise<void> {
      await refresh()
      if (!active.signal.aborted) timer = setTimeout(() => void poll(), 5000)
    }
    void poll()
    return () => { active.abort(); clearTimeout(timer) }
  }, [refresh])

  async function start(slot: Slot): Promise<void> {
    setStartStatus((values) => ({ ...values, [slot]: '正在启动…' }))
    try {
      await write(path + '/' + slot + '/start', {}, taskId, 90000)
      setStartStatus((values) => ({ ...values, [slot]: '' }))
    } catch (error) {
      setStartStatus((values) => ({ ...values, [slot]: error instanceof WriteRefused ? error.message : '启动结果待核实，请查看会话状态。' }))
    } finally {
      void refresh()
    }
  }
  async function choose(slot: Slot): Promise<void> {
    if (!comparison || selecting) return
    setSelecting(true)
    setActionError('')
    try {
      await write(path + '/selection', { slot, expected_version: comparison.version }, taskId)
      setComparing(false)
    } catch (error) {
      setActionError(error instanceof WriteRefused ? error.message : '选择结果待核实，请查看当前偏好。')
    } finally {
      await refresh()
      setSelecting(false)
    }
  }
  if (comparison === undefined) return <p role="status" className="text-sm text-muted-foreground">
    {readError ? '无法读取事项方案。' : '正在读取事项方案…'} {readError && <button className={quietClass} onClick={() => void refresh()}>重试</button>}
  </p>
  const selected = comparison?.candidates.find((row) => row.slot === comparison.selected)
  const latest = comparison?.feedback.filter((entry) => entry.slot === selected?.slot).at(-1)
  const collapsed = Boolean(secondary && !revealed)
  const compact = Boolean(selected && !comparing)
  const name = (row: Comparison['candidates'][number]) => {
    const first = row.direction.trim().split(/[。！？\n：]/u)[0]?.replace(/^本候选是(?=.)/u, '') || row.direction
    return first.length > 48 ? first.slice(0, 47) + '…' : first
  }
  const summary = selected ? '已选 ' + selected.slot + ' · ' + name(selected) : '方案对比'
  return <section aria-label="事项方案" className={comparison ? 'candidate-comparison' : 'grid gap-3'}>
    {readError && <p role="status">刷新失败，显示上次读取的方案。</p>}
    {!comparison ? <CreateComparison taskId={taskId} projectId={projectId} path={path} onCreated={() => {
      void refresh()
      for (const slot of slots) void start(slot)
    }} /> : <>
      <header className="candidate-heading workflow-row">
        <h3>{summary}</h3>
        {secondary && <button type="button" className="workflow-link" aria-expanded={!collapsed}
          onClick={() => setRevealed(!revealed)}>{collapsed ? '查看方案' : '收起方案'}</button>}
        {selected && !collapsed && <button type="button" className="workflow-link"
          aria-expanded={comparing} onClick={() => setComparing(!comparing)}>
          <Columns2 size={16} />{comparing ? '收起对比' : '重新对比'}
        </button>}
      </header>
      {!collapsed && <>
        {selected && latest && <p className="candidate-result" role="status">
          {latest.state === 'input_accepted' ? selected.slot + ' 已收到上条意见，修改结果待确认。'
            : selected.slot + ' · ' + (receipts[latest.state] ?? '送达待核实')}
        </p>}
        <div className={compact ? 'candidate-compact' : 'candidate-pair'}>
          {comparison.candidates.map(row => <div key={row.slot} hidden={compact && row.slot !== selected?.slot}>
            <CandidatePanel row={row} taskId={taskId} baseline={comparison.baseline}
              chosen={comparison.selected === row.slot} onChoose={() => void choose(row.slot)}
              selecting={selecting || readError} onStart={() => void start(row.slot)} starting={startStatus[row.slot]} />
          </div>)}
        </div>
        {actionError && <p role="status">{actionError}</p>}
        {selected && <CandidateFeedback key={selected.slot} path={path} slot={selected.slot}
          binding={JSON.stringify([selected.worktree_id, selected.session_id])}
          version={comparison.version} canSend={selected.can_send && !readError && !selecting}
          reason={readError ? '暂时无法读取会话' : details[selected.detail] || runState[selected.state]}
          drafts={feedbackDrafts ?? localDrafts} history={comparison.feedback}
          refresh={() => void refresh()} onUnauthorized={onUnauthorized} />}
        {comparison.feedback.length > 0 && <details className="workflow-history">
          <summary><History size={16} />之前的意见（{comparison.feedback.length}）</summary>
          <ul>{[...comparison.feedback].reverse().map((row) => <li key={row.request_id}>
            <strong>{'方案 ' + row.slot + ' · ' + (receipts[row.state] ?? '送达待核实')}</strong>
            <p>{row.text}</p>
          </li>)}</ul>
        </details>}
      </>}
    </>}
  </section>
}
