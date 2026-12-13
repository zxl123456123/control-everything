import { useEffect, useId, useRef, useState } from 'react'
import { ChevronRight, ShieldCheck } from 'lucide-react'
import { z } from 'zod'
import { contextFetch, remoteContext } from './remote-context'
import { postWorkflow } from './workflow-request'

const id = z.string().min(1)
const reference = z.object({
  task_id: id, project_id: id, flow_id: id, step_id: id, delivery_id: id.nullable(),
  wait_ref: id, grant_ref: id, kind: id, flow_revision: z.number().int(), expected_revision: z.number().int(),
  progress_revision: z.number().int(), requirement_revision: z.number().int(),
  brief_revision: z.number().int(), plan_hash: id.nullish()
}).passthrough()
const decision = z.object({
  ref: reference.nullable(), kind: z.enum(['none', 'plan_choice', 'implement_choice', 'release', 'clarify', 'acceptance']),
  prior_ref: z.object({ task_id: id, wait_ref: id, grant_ref: id }).nullish(),
  question: z.string(), options: z.array(z.object({ id, label: id, impact: id })),
  actions: z.array(z.string()), reason: z.string().nullish(), latest_result: z.string().nullish()
})
const offer = z.object({
  offer_id: id, delivery_version: z.number().int(), repository: id, branch: z.literal('develop'),
  expected_base: id, effect: z.literal('push_after_retest')
})
const challenge = z.object({ challenge_id: id, code: id, expires_at: id })
type Decision = z.infer<typeof decision>
type Ref = z.infer<typeof reference>
type Challenge = z.infer<typeof challenge> & { proof: string; ticket?: string }
type Pending = {
  command: Readonly<{ ref: Ref; client_token: string; action: string; confirmed: true }>
  summary: string
  question: string
  retryable: boolean
}
export type DecisionRequests = Map<string, Pending>
export type DecisionResult = { waitRef: string; question: string; text: string }
const primary = 'platform-workflow-primary-button'
const quiet = 'platform-workflow-quiet-button'
const pathFor = (taskId: string) => '/api/workspace/tasks/' + encodeURIComponent(taskId) + '/automation-decision'
const hex = (bytes: Uint8Array) => Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')

export async function readDecision(taskId: string, signal: AbortSignal, ticket?: string): Promise<Decision | undefined> {
  if (remoteContext()) return
  const response = await contextFetch(pathFor(taskId), {
    credentials: 'same-origin', cache: 'no-store',
    headers: { 'X-Session-Client': 'panel', ...(ticket ? { 'X-CE-Decision-Session': ticket } : {}) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
  })
  if (response.status === 401 || response.status === 403) throw new Error('session_expired')
  if (!response.ok) return
  return decision.safeParse(await response.json()).data
}

type Progress = {
  item: { id: string; project_id: string | null; revision?: number; progress_revision?: number; current_delivery_id?: string | null }
  automation: { pending_since: string | null; flows: {
    id: string; flow_revision?: number; requirement_revision: number | null; step_id?: string | null
    status: string; steps: { kind: string; status: string; delivery_id: string | null }[]
  }[] }
}

// A poll may straddle a second decision within the same flow. Match the
// complete public revision before rendering any action, including identification.
export function matchesProgress(value: Decision, progress: Progress): boolean {
  const { ref, kind } = value
  const { item, automation } = progress
  const flow = automation.flows[0]
  if (!ref || !flow || automation.pending_since || kind !== ref.kind ||
      ref.task_id !== item.id || ref.project_id !== item.project_id ||
      ref.expected_revision !== item.revision || ref.progress_revision !== item.progress_revision ||
      ref.flow_id !== flow.id || ref.flow_revision !== flow.flow_revision ||
      ref.requirement_revision !== flow.requirement_revision || ref.step_id !== flow.step_id) return false
  if (kind === 'acceptance') {
    return flow.status === 'awaiting_acceptance' && Boolean(ref.delivery_id) &&
      ref.delivery_id === item.current_delivery_id &&
      ref.delivery_id === flow.steps.filter((step) => ['implement', 'verify'].includes(step.kind)).at(-1)?.delivery_id
  }
  const last = flow.steps.at(-1)
  return kind !== 'none' && flow.status === 'waiting_user' && !ref.delivery_id &&
    last?.status === 'completed' && last.kind === (kind === 'implement_choice' ? 'implement' : 'plan_review')
}

async function closeChallenge(path: string, current: Challenge) {
  const body = { action: 'close', challenge_id: current.challenge_id,
    ...(current.ticket ? {} : { window_proof: current.proof }) }
  await postWorkflow(path + '/identity', body, 15000, current.ticket).catch(() => undefined)
}

export function WorkflowDecision({ value, requests, onRefresh, onTicket, onUnauthorized, onResolving }: {
  value: Decision; requests: DecisionRequests; onRefresh: (result?: DecisionResult) => void; onTicket: (ticket?: string) => void
  onResolving?: (resolving: boolean) => void
  onUnauthorized: () => void
}): React.JSX.Element | null {
  const groupId = useId()
  const ref = value.ref!
  const path = pathFor(ref.task_id)
  const key = JSON.stringify([ref.task_id, ref.wait_ref, ref.grant_ref])
  const [choice, setChoice] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [checking, setChecking] = useState<Challenge>()
  const [target, setTarget] = useState<z.infer<typeof offer>>()
  const lifetime = useRef(new AbortController())
  const active = useRef<Challenge | undefined>(undefined)
  const sending = useRef(false)
  const [unconfirmed, setUnconfirmed] = useState(() => requests.has(key))
  const pending = requests.get(key)
  const { actions, kind } = value
  const isChoice = kind === 'plan_choice' || kind === 'implement_choice'
  const canChoose = isChoice && actions.includes('choose') && value.options.length === 2 &&
    value.options[0].id !== value.options[1].id
  const allowOther = canChoose && actions.includes('other')
  const canIdentify = actions.includes('identify')

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => {
      controller.abort()
      if (active.current) void closeChallenge(path, active.current)
      active.current = undefined
      onTicket(undefined)
    }
  }, [path, onTicket])

  async function run(action: (signal: AbortSignal) => Promise<void>, resolving = false) {
    const signal = lifetime.current.signal
    if (signal.aborted || remoteContext() || sending.current) return
    sending.current = true
    if (resolving) onResolving?.(true)
    setBusy(true)
    setMessage('')
    try {
      await action(signal)
    } catch {
      if (signal.aborted) return
      setMessage(requests.has(key) ? '结果待核实，请查询这次提交。' : '操作暂不可用，请刷新后重试。')
      setUnconfirmed(requests.has(key))
    } finally {
      sending.current = false
      if (resolving) onResolving?.(false)
      if (!signal.aborted) setBusy(false)
    }
  }
  function validate(response: Response, signal: AbortSignal): boolean {
    if (signal.aborted) return false
    if ([401, 403].includes(response.status)) { onUnauthorized(); return false }
    if (response.status === 409) {
      setTarget(undefined)
      setChoice('')
      setMessage('问题或权限已变化，请核对最新状态。')
      onRefresh()
      return false
    }
    if (!response.ok) throw new Error()
    return true
  }
  async function identify(signal: AbortSignal) {
    const proof = hex(crypto.getRandomValues(new Uint8Array(32)))
    const commitment = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(proof))))
    const response = await postWorkflow(path + '/identity', {
      action: 'begin', ref, window_proof_hash: commitment
    }, 15000, undefined, signal)
    if (!validate(response, signal)) return
    const issued = { ...challenge.parse(await response.json()), proof }
    if (signal.aborted) { void closeChallenge(path, issued); return }
    active.current = issued
    setChecking(issued)
  }
  async function redeem(signal: AbortSignal) {
    if (!checking) return
    if (Date.parse(checking.expires_at) <= Date.now()) { onUnauthorized(); return }
    const response = await postWorkflow(path + '/identity', {
      action: 'redeem', challenge_id: checking.challenge_id, window_proof: checking.proof
    }, 15000, undefined, signal)
    if (!validate(response, signal)) return
    if (response.status === 202) { setMessage('还没有收到确认。请在飞书核对短码。'); return }
    const { ticket } = z.object({ ticket: id }).parse(await response.json())
    if (signal.aborted) return
    active.current = { ...checking, proof: '', ticket }
    setChecking(undefined)
    onTicket(ticket)
  }
  async function inspect(signal: AbortSignal) {
    const response = await postWorkflow(path + '/offer', { ref }, 15000, active.current?.ticket, signal)
    if (!validate(response, signal)) return
    const body = await response.json()
    if (signal.aborted) return
    const target = offer.safeParse(body)
    if (target.success) setTarget(target.data)
    else setMessage(typeof body?.reason === 'string' ? body.reason : '推送目标暂不可用。')
  }
  async function outcome(response: Response, request: Pending, signal: AbortSignal, fromStatus = false) {
    if (signal.aborted || requests.get(key) !== request) return
    if ([401, 403].includes(response.status)) {
      requests.delete(key)
      setUnconfirmed(false)
      validate(response, signal)
      return
    }
    if (!response.ok && response.status !== 409) throw new Error()
    // A 409 can carry the authoritative answer from the other channel. A plain
    // conflict only invalidates this question and never confirms a result.
    const result = await response.json().catch(() => null)
    if (signal.aborted || requests.get(key) !== request) return
    const original = request.command.ref
    const matches = result?.ref?.wait_ref === original.wait_ref && result.ref.task_id === original.task_id &&
      result.ref.grant_ref === original.grant_ref
    if (response.status === 409 && (!matches || result.disposition !== 'handled')) {
      requests.delete(key)
      setUnconfirmed(false)
      validate(response, signal)
      return
    }
    if (!matches) throw new Error()
    if (fromStatus && result.disposition === 'unknown') {
      request.retryable = true
      setUnconfirmed(true)
      setMessage('暂未查到本次决定，原请求可能仍在途中。可继续核对，或重试原决定。')
      return
    }
    if (!['applied', 'replayed', 'handled'].includes(result.disposition)) throw new Error()
    requests.delete(key)
    setUnconfirmed(false)
    setChoice('')
    setText('')
    const text = typeof result.latest_result === 'string' ? result.latest_result.trim() : ''
    onRefresh(text ? { waitRef: original.wait_ref, question: request.question, text } : undefined)
  }
  async function verify(request: Pending, signal: AbortSignal) {
    const { ref, client_token } = request.command
    request.retryable = false
    const response = await postWorkflow(path + '/status', { ref, client_token }, 15000, active.current?.ticket, signal)
    await outcome(response, request, signal, true)
  }
  async function sendOriginal(request: Pending, signal: AbortSignal) {
    if (requests.get(key) !== request || !actions.includes(request.command.action)) return
    request.retryable = false
    const response = await postWorkflow(path, request.command, 30000, active.current?.ticket, signal).catch(() => null)
    if (signal.aborted) return
    if (!response || response.status === 408 || response.status >= 500) return verify(request, signal)
    if (!response.ok && ![401, 403, 409].includes(response.status)) {
      requests.delete(key)
      setUnconfirmed(false)
      setMessage('提交未受理，请检查内容和当前权限。')
      return
    }
    await outcome(response, request, signal)
  }
  async function submit(action: string, label: string, params: object, signal: AbortSignal) {
    if (!actions.includes(action) || requests.has(key)) return
    const option = value.options.find((entry) => 'choice:' + entry.id === choice)
    const summary = [label, option?.label, text.trim(), action === 'integrate' && target &&
      target.repository + ' · ' + target.branch + ' · 第 ' + target.delivery_version + ' 版'].filter(Boolean).join(' · ')
    const request: Pending = {
      command: Object.freeze({ ref: Object.freeze({ ...ref }), client_token: crypto.randomUUID(), action,
        confirmed: true as const, ...params }),
      question: isChoice ? value.question : '', summary, retryable: false
    }
    requests.set(key, request)
    await sendOriginal(request, signal)
  }

  const send = (action: string, label: string, params: object = {}, disabled = false) =>
    <button type="button" className={primary} disabled={busy || disabled}
      onClick={() => void run((signal) => submit(action, label, params, signal), true)}>{label}</button>
  const radio = (id: string, label: string, impact: string) =>
    <label key={id}>
      <input type="radio" name={groupId} value={id} checked={choice === id} disabled={busy}
        onChange={() => { setChoice(id); setMessage(''); setText('') }} />
      <span><strong>{label}</strong><span className="workflow-muted">{impact}</span></span>
    </label>
  const field = (label: string) => <textarea aria-label={label} rows={3} maxLength={accepting ? 10000 : 2000}
    placeholder={label} className="platform-workflow-field" disabled={busy}
    value={text} onChange={(event) => setText(event.target.value)} />
  const accepting = kind === 'acceptance'
  const choiceId = value.options.find((option) => 'choice:' + option.id === choice)?.id
  const verdicts = [
    ['record', '只通过验收', '完成事项，不推送代码。'],
    ['changes_requested', '要求修改', '把意见交给当前流程返修。'],
    ['rejected', '拒绝交付', '不继续执行。'],
    ['integrate', '通过并授权推送', '复测通过后将推送到远端 develop。']
  ].filter(([action]) => actions.includes(action))
  return <section className="workflow-decision" aria-label="当前决定">
    <h3>{value.question || (accepting ? '确认本版交付' : '等待决定')}</h3>
    {value.reason && <p className="workflow-muted">{value.reason}</p>}
    {message && <p role="status">{message}</p>}
    {canIdentify ? checking ? <>
      <p>在飞书核对本窗口的短码 <strong>{checking.code}</strong> 并确认身份。</p>
      <button type="button" className={primary} disabled={busy} onClick={() => void run(redeem)}>已在飞书确认，核对身份</button>
    </> : <button className={quiet + ' workflow-inline'} type="button" disabled={busy}
      onClick={() => void run(identify)}><ShieldCheck size={16} />在这台电脑确认身份</button>
      : unconfirmed && pending ? <>
        <div className="workflow-quote"><strong>上次提交</strong><p>{pending.summary}</p></div>
        <div className="workflow-actions">
          <button type="button" className={quiet} disabled={busy}
            onClick={() => void run((signal) => verify(pending, signal), true)}>核对决定结果</button>
          {pending.retryable && actions.includes(pending.command.action) &&
            <button type="button" className={primary} disabled={busy}
              onClick={() => void run((signal) => sendOriginal(pending, signal), true)}>重试原决定</button>}
        </div>
      </>
      : <>
        {canChoose && <>
          <div className="workflow-choices">
            {value.options.map((item) => radio('choice:' + item.id, item.label, item.impact))}
            {allowOther && radio('other', '其他想法', '保留已有成果，按新要求重新规划，等你确认再实施。')}
          </div>
          {choice === 'other' && allowOther ? <>
            {field('新的要求')}
            {send('other', '提交新要求，重新拟定', { text: text.trim() }, !text.trim())}
          </> : send('choose', kind === 'plan_choice' ? '确认并重新规划' : '确认并继续当前实施',
            { option_id: choiceId }, !choiceId)}
        </>}
        {kind === 'release' && actions.includes('release') && ref.plan_hash &&
          send('release', '按这版开始实施', { plan_hash: ref.plan_hash })}
        {kind === 'clarify' && actions.includes('clarify') && <>
          {field('补充你的回答')}
          {send('clarify', '提交回答，重新审查', { text: text.trim() }, !text.trim())}
        </>}
        {accepting && <>
          <div className="workflow-choices">{verdicts.map(([id, label, why]) => radio(id, label, why))}</div>
          {choice === 'record' && actions.includes(choice) && send(choice, '只通过验收')}
          {['changes_requested', 'rejected'].includes(choice) && actions.includes(choice) && <>
            {field('填写原因')}
            {send(choice, choice === 'rejected' ? '确认拒绝交付' : '提交修改意见', { reason: text.trim() }, !text.trim())}
          </>}
          {choice === 'integrate' && actions.includes(choice) && (target ? <>
            <div className="workflow-quote">
              第 {target.delivery_version} 版复测通过后将推送到远端 <strong>{target.repository}</strong> 的 <strong>{target.branch}</strong> 分支。
              <p>当前基线 <code>{target.expected_base}</code></p>
            </div>
            {send(choice, '通过验收并授权复测后推送', { offer_id: target.offer_id })}
          </> : <button type="button" className={quiet} disabled={busy} onClick={() => void run(inspect)}>
            核对推送目标 <ChevronRight size={15} />
          </button>)}
        </>}
      </>}
  </section>
}
