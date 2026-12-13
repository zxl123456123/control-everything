import { Check, ChevronDown, Circle, Clock3, GitPullRequest, LoaderCircle, Maximize2, Minimize2, OctagonAlert, Pause, Plus, X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { Suspense, useCallback, useEffect, useId, useRef, useState } from 'react'
import { z } from 'zod'
import { lazyWithRetry as lazy } from '@/lib/lazy-with-retry'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../components/ui/sheet'
import { contextFetch, onContextInactive, remoteContext } from './remote-context'
import { FeedbackDrafts } from './CandidateFeedback'
import { WorkflowDecision, matchesProgress, readDecision, type DecisionRequests, type DecisionResult } from './WorkflowDecision'
import { DeliveryEvidence } from './DeliveryEvidence'
import type { PlatformProjectBootstrap } from './platform-project-bootstrap'
import type { PendingAutomation } from './ProjectAutomationControls'

const CreateWorkflowTask = lazy(() => import('./ProjectAutomationControls').then((module) => ({ default: module.CreateWorkflowTask })))
const RunAutomation = lazy(() => import('./ProjectAutomationControls').then((module) => ({ default: module.RunAutomation })))
const TaskCandidateComparison = lazy(() => import('./TaskCandidateComparison'))

const taskSchema = z.object({ id: z.string(), project_id: z.string().nullable(), title: z.string(), state: z.string().optional() })
const taskPage = z.object({ items: z.array(taskSchema), total: z.number(), list_revision: z.number() })
const stepSchema = z.object({
  kind: z.string(), status: z.string(), attempt: z.number(), updated_at: z.string(),
  exit_code: z.number().nullable(), target_sha: z.string().nullable(),
  candidate_test_passed: z.number().nullish(),
  target_test_passed: z.number().nullable(), delivery_id: z.string().nullable(),
  review_verdict: z.enum(['approve', 'revise', 'discuss']).nullable().optional()
})
const reviewSchema = z.object({
  delivery_id: z.string(), verdict: z.string(), reason: z.string().nullable(), created_at: z.string()
})
const automationSchema = z.object({
  pending_since: z.string().nullable(),
  flows: z.array(z.object({
    id: z.string(), status: z.string(), phase: z.string(), reason: z.string().nullable(),
    integration_approved: z.number().optional(), flow_revision: z.number().int().optional(), step_id: z.string().nullish(),
    requirement_revision: z.number().nullable(), steps: z.array(stepSchema), reviews: z.array(reviewSchema)
  }))
})
const taskDetail = z.object({ item: taskSchema.extend({ current_delivery_id: z.string().nullish(),
  revision: z.number().int().optional(), progress_revision: z.number().int().optional() }), automation: automationSchema })
type Task = z.infer<typeof taskSchema>
type Automation = z.infer<typeof automationSchema>
type Flow = Automation['flows'][number]

const stages = [
  ['prepare', '接收与准备'], ['plan', '制定方案'], ['plan_review', '独立方案审查'],
  ['implement', '实现'], ['verify', '测试'], ['code_review', '独立代码审查'],
  ['acceptance', '人工验收'], ['retest', '候选与目标复测'], ['integrate', '集成 develop']
] as const
const statuses: Record<string, string> = {
  queued: '排队中', reserved: '排队中', dispatching: '正在启动', running: '进行中',
  waiting_user: '等待人工决定', waiting_external: '等待处理', awaiting_acceptance: '等待指定人验收',
  integrating: '集成中', completed: '已完成', failed: '失败', unknown: '结果待核实',
  cancelling: '正在取消', cancelled: '已取消', paused: '已暂停', idle: '未开始', skipped: '无需审查',
  waiting_retest: '等待复测回执', integration_approved: '已批准，复测通过后集成',
  integration_running: '复测与集成中', integrated: '已集成',
  review_unverified: '审查已返回，结论待核实', discussion: '需要讨论',
  approved: '通过', changes_requested: '要求修改', rejected: '未通过'
}
const reasons: Record<string, string> = {
  decision_authority_changed: '原授权已变更。请先核对已有改动，确认指定人后再从飞书重新交办。',
  decision_dispatch_unconfirmed: '原操作是否已执行还未核实。请先检查原会话，暂勿重复交办。',
  superseded_by_requirement: '已被新要求取代',
  verification_evidence_invalid: '交付证据已变化，等待重新核实',
  acceptance_changes_requested: '指定验收人已提出修改意见',
  acceptance_rejected: '指定验收人未通过本次交付',
  integration_not_connected: '等待登记 develop 集成目标',
  integration_incomplete: '集成结果未核实',
  integration_rejected: '集成已停止',
  verification_not_configured: '等待配置验证命令',
  repair_budget_exhausted: '自动返修次数已用完',
  requirement_changed: '需求已变更，等待核对当前版本',
  agent_not_supported: '等待选择支持自动推进的 Agent'
}
const label = (status: string): string => statuses[status] ?? statuses.unknown
function stepStatus(step: Flow['steps'][number]): string {
  if (step.status !== 'completed' || !['plan_review', 'code_review'].includes(step.kind)) return step.status
  if (!step.review_verdict) return 'review_unverified'
  return { approve: 'approved', revise: 'changes_requested', discuss: 'discussion' }[step.review_verdict]
}
const terminal = new Set(['completed', 'failed', 'cancelled'])
const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

function integrationStatus(flow: Flow, step: Flow['steps'][number] | undefined): string | undefined {
  if (flow.phase !== 'integration') return undefined
  if (step?.status === 'completed' && step.target_sha) return 'integrated'
  if (flow.status === 'completed' || step?.status === 'unknown' || flow.reason === 'integration_incomplete') return 'unknown'
  if (['running', 'integrating'].includes(flow.status)) return 'integration_running'
  if (flow.status === 'waiting_external' && flow.reason === 'integration_not_connected' && flow.integration_approved === 1) {
    return 'integration_approved'
  }
  return undefined
}

function StatusIcon({ status }: { status: string }): React.JSX.Element {
  const icon = ['completed', 'approved', 'integrated'].includes(status) ? [Check, 'text-emerald-500'] as const
    : ['failed', 'rejected', 'changes_requested'].includes(status) ? [X, 'text-red-500'] as const
    : ['unknown', 'review_unverified'].includes(status) ? [OctagonAlert, 'text-amber-500'] as const
    : ['running', 'integrating', 'integration_running', 'dispatching', 'cancelling'].includes(status) ? [LoaderCircle, 'text-primary'] as const
    : ['idle', 'skipped'].includes(status) ? [Circle, 'text-muted-foreground'] as const
    : ['paused', 'cancelled'].includes(status) ? [Pause, 'text-muted-foreground'] as const
    : [Clock3, 'text-amber-500'] as const
  const [Icon, color] = icon
  return <Icon size={17} className={`shrink-0 ${color}`} aria-hidden="true" />
}

function StageList({ flow, current, versions, onDelivery }: {
  flow: Flow; current: boolean; versions: Map<string, number>; onDelivery: (id: string) => void
}): React.JSX.Element {
  const deliveries = flow.steps.filter((step) => step.delivery_id)
  const lastReview = flow.reviews.filter((review) => review.delivery_id === deliveries.at(-1)?.delivery_id).at(-1)
  const integration = flow.steps.filter((step) => step.kind === 'integrate').at(-1)
  const integrationState = integrationStatus(flow, integration)
  const candidatePassed = integration?.status === 'completed' && integration.candidate_test_passed === 1
  const targetPassed = integration?.status === 'completed' && integration.target_test_passed === 1
  const phase = flow.phase === 'integration' ? 'integrate'
    : flow.phase === 'implementation' ? (flow.reason === 'verification_not_configured' ? 'verify' : 'implement')
    : flow.phase
  return (
    <ul className="platform-workflow-stages list-none p-0" aria-label="自动推进阶段">
      {stages.map(([kind, title]) => {
        const steps = flow.steps.filter((step) => step.kind === kind)
        const active = current && !terminal.has(flow.status) && phase === kind
        const latest = steps.at(-1)
        let status = latest ? stepStatus(latest) : 'idle'
        if (kind === 'acceptance' && deliveries.length) status = lastReview?.verdict ?? 'awaiting_acceptance'
        if (kind === 'code_review' && deliveries.length && !steps.length) status = 'skipped'
        if (active && !(latest?.status === 'completed' && ['plan_review', 'code_review'].includes(kind))) status = flow.status
        if (kind === 'integrate' && integrationState) status = integrationState
        if (kind === 'retest') {
          if (candidatePassed && targetPassed) status = 'approved'
          else if (integrationState === 'integrated' || integrationState === 'unknown') status = 'unknown'
          else if (integrationState === 'integration_running') status = 'waiting_retest'
        }
        const hasEvidence = steps.length > 0 || (kind === 'acceptance' && deliveries.length > 0)
          || (kind === 'retest' && ['approved', 'unknown'].includes(status))
        const quietStatus = status === 'idle' || (!active && ['completed', 'approved'].includes(status) && !['retest', 'integrate'].includes(kind))
        const moving = active && ['running', 'integrating', 'integration_running', 'dispatching', 'cancelling'].includes(status)
        const row = <>
          <span className="platform-workflow-stage-marker"><StatusIcon status={status} /></span>
          <span className="min-w-0 font-medium">{title}</span>
          <span className={quietStatus ? 'sr-only' : 'platform-workflow-stage-status ml-auto min-w-0 text-right text-sm text-muted-foreground'}>
            {active && flow.reason && !(kind === 'integrate' && integrationState) ? reasons[flow.reason] ?? label(status) : label(status)}
          </span>
        </>
        return (
          <li key={kind} aria-current={active ? 'step' : undefined} data-status={status} data-moving={moving ? 'true' : undefined}>
            {hasEvidence ? <details>
              <summary className="platform-workflow-stage-row cursor-pointer list-none rounded focus-visible:outline-2 focus-visible:outline-primary">
                {row}
                <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              </summary>
              <div className="platform-workflow-stage-evidence space-y-1 break-words pb-3 text-sm text-muted-foreground">
                {steps.map((step, index) => <p key={`${step.attempt}:${index}`}>
                  第 {index + 1} 次 · {label(stepStatus(step))}
                  {step.exit_code === null ? '' : ` · 退出码 ${step.exit_code}`}
                  {step.target_sha && <> · 提交 <code className="break-all">{step.target_sha}</code></>}
                  {Number.isFinite(Date.parse(step.updated_at)) && <> · {clock.format(new Date(step.updated_at))}</>}
                </p>)}
                {kind === 'acceptance' && deliveries.map((step) => (
                  <div key={step.delivery_id}>
                    {step.delivery_id && <button type="button" className="platform-evidence-link"
                      onClick={() => onDelivery(step.delivery_id!)}>查看第 {versions.get(step.delivery_id)} 版交付证据</button>}
                    {flow.reviews.filter((review) => review.delivery_id === step.delivery_id).map((review) =>
                      <p key={review.created_at}>
                        {label(review.verdict)}{review.reason && ` · ${review.reason}`}
                        {Number.isFinite(Date.parse(review.created_at)) && <> · {clock.format(new Date(review.created_at))}</>}
                      </p>)}
                  </div>
                ))}
                {kind === 'retest' && hasEvidence && <>
                  <p>候选副本复测{candidatePassed ? '已通过' : '结果待核实'}。</p>
                  <p>develop 目标副本复测{targetPassed ? '已通过' : '结果待核实'}。</p>
                </>}
              </div>
            </details> : <div className="platform-workflow-stage-row">{row}</div>}
          </li>
        )
      })}
    </ul>
  )
}

async function get(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await contextFetch(path, {
    credentials: 'same-origin', headers: { 'X-Session-Client': 'panel' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
  })
  if (!response.ok) throw new Error([401, 403].includes(response.status) ? 'session_expired' : '读取任务流水线失败')
  return response.json()
}

async function readTasks(projectId: string, signal: AbortSignal): Promise<Task[]> {
  const tasks: Task[] = []
  let revision: number | undefined
  let offset = 0
  do {
    const query = new URLSearchParams({ project_id: projectId, limit: '100', offset: String(offset) })
    if (revision !== undefined) query.set('list_revision', String(revision))
    const page = taskPage.parse(await get(`/api/workspace/items?${query}`, signal))
    if (page.items.some((item) => item.project_id !== projectId)) throw new Error('事项所属项目已变化')
    tasks.push(...page.items)
    offset += page.items.length
    revision = page.list_revision
    if (offset >= page.total) return tasks
    if (page.items.length === 0) throw new Error('项目事项读取不完整')
  } while (!signal.aborted)
  return []
}

type WorkflowContext = {
  pending: Map<string, PendingAutomation>
  drafts: FeedbackDrafts
  requests: DecisionRequests
  onUnauthorized: () => void
}

function WorkflowProgress({ projectId, task, execution, context }: {
  projectId: string
  task: Task
  execution?: PlatformProjectBootstrap
  context: WorkflowContext
}): React.JSX.Element {
  const { drafts, pending, requests, onUnauthorized } = context
  const taskId = task.id
  const [detail, setDetail] = useState<z.infer<typeof taskDetail>>()
  const [answer, setAnswer] = useState<Awaited<ReturnType<typeof readDecision>>>()
  const [previous, setPrevious] = useState<DecisionResult & { nextWait?: string; publicResult?: string }>()
  const visibleQuestion = useRef<Awaited<ReturnType<typeof readDecision>>>(undefined)
  const resolving = useRef(false)
  const currentRead = useRef<AbortController | null>(null)
  const [ticket, setTicket] = useState<string>()
  const [generation, setGeneration] = useState(0)
  const [unavailable, setUnavailable] = useState(false)
  const [mismatch, setMismatch] = useState(false)
  const [choice, setChoice] = useState<string>()
  const [hasComparison, setHasComparison] = useState(false)
  const onComparison = useCallback(() => setHasComparison(true), [])
  const refresh = useCallback((result?: DecisionResult) => {
    currentRead.current?.abort()
    visibleQuestion.current = undefined
    setTicket(undefined)
    setPrevious(result)
    setAnswer(undefined)
    setGeneration((value) => value + 1)
  }, [])
  const evidenceHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    currentRead.current = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => { controller.abort(); clearTimeout(timer) }
    const unsubscribe = onContextInactive(() => { stop(); setDetail(undefined); setUnavailable(true) })
    const poll = async (): Promise<void> => {
      try {
        // A new question may reject the old ticket before the original POST
        // returns its authorized receipt. Finish that request before refreshing.
        if (resolving.current || controller.signal.aborted) return
        const [raw, question] = await Promise.all([
          get('/api/workspace/agent-tasks/' + encodeURIComponent(taskId), controller.signal),
          execution ? readDecision(taskId, controller.signal, ticket).catch((error) => {
            if (error.message === 'session_expired' && !controller.signal.aborted && !resolving.current) onUnauthorized()
            return undefined
          }) : undefined
        ])
        if (controller.signal.aborted || resolving.current) return
        const result = taskDetail.parse(raw)
        if (result.item.id !== taskId || result.item.project_id !== projectId) {
          setAnswer(undefined)
          setDetail(undefined)
          setUnavailable(true)
          return
        }
        // A verified window can receive its old question's answer in place of
        // the next question. Read the next one without carrying that ticket.
        const prior = question?.prior_ref
        if (prior) {
          const original = visibleQuestion.current
          if (!ticket || !original?.ref || prior.task_id !== taskId ||
              original.ref.wait_ref !== prior.wait_ref || original.ref.grant_ref !== prior.grant_ref ||
              question.ref || question.kind !== 'none' || question.actions.length || !question.latest_result?.trim()) {
            onUnauthorized()
            return
          }
          refresh({ waitRef: prior.wait_ref, text: question.latest_result.trim(),
            question: original.kind === 'plan_choice' || original.kind === 'implement_choice' ? original.question : '' })
          return
        }
        const stale = Boolean(question?.ref && !matchesProgress(question, result))
        if (ticket && (question?.actions.includes('identify') || stale)) {
          onUnauthorized()
          return
        }
        if (question && !stale) {
          const wait = question.ref?.wait_ref
          const currentResult = question.latest_result
          setPrevious((receipt) => {
            if (!receipt || wait === receipt.waitRef) return receipt
            // Bind the receipt to the first public state after releasing the
            // old ticket. A later wait or result must speak for itself.
            if (!currentResult || (wait && !question.actions.length)) return undefined
            if (receipt.publicResult) return receipt.nextWait === wait && receipt.publicResult === currentResult
              ? receipt : undefined
            return { ...receipt, nextWait: wait, publicResult: currentResult }
          })
        }
        setMismatch(stale)
        setDetail(result)
        visibleQuestion.current = stale ? undefined : question
        setAnswer(stale ? undefined : question)
        setUnavailable(false)
      } catch (error) {
        if (!controller.signal.aborted && !resolving.current) {
          if (error instanceof Error && error.message === 'session_expired') onUnauthorized()
          setUnavailable(true)
          setAnswer(undefined)
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000)
      }
    }
    if (!controller.signal.aborted) void poll()
    return () => { unsubscribe(); stop() }
  }, [projectId, taskId, execution, generation, ticket, onUnauthorized, refresh])
  if (!detail) return <p role="status" className="text-muted-foreground">{unavailable ? '暂时无法读取流水线，正在重试。' : '正在读取流水线…'}</p>
  const workflow = detail.automation
  const [current, ...history] = workflow.flows
  const versions = new Map<string, number>()
  for (const flow of [...workflow.flows].reverse()) {
    for (const step of flow.steps) {
      if (step.delivery_id) versions.set(step.delivery_id, versions.size + 1)
    }
  }
  const latest = current?.steps.filter((step) => ['implement', 'verify'].includes(step.kind)).at(-1)
  const currentId = !workflow.pending_since && latest?.delivery_id === detail.item.current_delivery_id
    ? latest?.delivery_id : null
  const selectedId = choice && versions.has(choice) ? choice : currentId
  const historical = Boolean(selectedId && selectedId !== currentId)
  const version = selectedId ? `${selectedId === currentId ? '本次交付' : '历史交付'} · 第 ${versions.get(selectedId)} 版` : '本次交付'
  const openVersion = (id: string): void => {
    setChoice(id)
    evidenceHeading.current?.focus()
  }
  const activeFlow = Boolean(current && !terminal.has(current.status))
  const inProgress = Boolean(workflow.pending_since || activeFlow)
  const integration = current?.steps.filter((step) => step.kind === 'integrate').at(-1)
  const integrationState = current && integrationStatus(current, integration)
  const latestDecision = answer?.ref && answer.ref.wait_ref !== previous?.waitRef && !historical && !unavailable
  const latestResult = previous && !answer?.latest_result?.startsWith(previous.text) ? previous.text : answer?.latest_result
  const priority = Boolean(latestDecision || inProgress || current?.status === 'failed' || historical)
  const runningStage = current && stages.find(([id]) => id === current.phase)?.[1]
  return (
    <div className="workflow-content">
      {unavailable && <p role="status" className="workflow-muted">刷新失败，显示上次读取的进度。</p>}
      {mismatch && <p role="status">问题已变化，正在核对当前版本。</p>}
      {workflow.pending_since && <p role="status">已收到新交办，等待调度。</p>}
      {!historical && !workflow.pending_since && current && !latestDecision &&
        <p role="status" className="platform-workflow-current break-words font-medium">
          {integrationState ? label(integrationState) : (current.reason && reasons[current.reason]) ||
            (current.status === 'running' && runningStage ? '正在' + runningStage : label(current.status))}
          {integrationState === 'integrated' && <> · 提交 <code className="break-all">{integration?.target_sha}</code></>}
        </p>}
      {!historical && !answer?.ref && answer?.reason && <p className="workflow-muted">{answer.reason}</p>}
      {!historical && latestResult && <section role="status" aria-label="上次决定" className="workflow-quote">
        <strong>{previous?.question ? '上一题 · ' + previous.question : '上次决定'}</strong>
        <p>{latestResult}</p>
      </section>}
      {!unavailable && (versions.size > 0 || latest?.status === 'failed') && <section className="grid min-w-0 gap-2" aria-label="交付证据">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 ref={evidenceHeading} tabIndex={-1} className="text-lg font-semibold">{version}</h3>
          {(versions.size > 1 || !currentId) && <select aria-label="交付版本" className="platform-evidence-version"
            value={selectedId ?? ''} onChange={(event) => setChoice(event.target.value)}>
            {!currentId && <option value="">本轮验收</option>}
            {[...versions].reverse().map(([id, number]) => <option key={id} value={id}>
              {id === currentId ? '当前' : '历史'} · 第 {number} 版
            </option>)}
          </select>}
        </div>
        {historical && <div className="workflow-row">
          <span>{currentId ? '已有新版，正在查看历史交付。' : '正在查看历史版本，仅供查阅。'}</span>
          <button type="button" className="workflow-link" onClick={() => setChoice(undefined)}>
            {currentId ? '查看当前版' : '返回本轮'}
          </button>
        </div>}
        {selectedId ? <DeliveryEvidence key={selectedId} taskId={taskId} deliveryId={selectedId} version={version} onViewing={setChoice} />
          : <p className="text-sm text-muted-foreground">{latest?.status === 'failed'
            ? '本轮验证失败，未生成本次交付证据。' : '本轮尚无已发布的交付证据，验收要求待验证。'}</p>}
      </section>}
      {latestDecision && answer?.ref &&
        <WorkflowDecision key={[answer.ref.wait_ref, answer.ref.grant_ref].join(':')} value={answer}
          requests={requests} onRefresh={refresh} onTicket={setTicket} onUnauthorized={onUnauthorized}
          onResolving={(active) => { resolving.current = active }} />}
      {execution && !historical && <Suspense fallback={null}>
        <TaskCandidateComparison taskId={task.id} projectId={projectId} onComparison={onComparison}
          feedbackDrafts={drafts} secondary={priority} onUnauthorized={onUnauthorized} />
      </Suspense>}
      {(current || execution || history.length > 0) && <details className="workflow-history" open={!hasComparison && !priority && !current}>
        <summary>{current || inProgress ? '流程记录' : '自动推进'}</summary>
        {execution && !historical && <Suspense fallback={null}>
          <RunAutomation execution={execution} task={task} pending={pending} available={!inProgress && !unavailable}
            pendingDispatch={Boolean(workflow.pending_since)}
            flowId={current?.id} activeFlow={activeFlow} />
        </Suspense>}
        {current && <StageList key={current.id} flow={current} current versions={versions} onDelivery={openVersion} />}
        {history.map((flow) => <details key={flow.id} className="border-t border-border/60">
        <summary className="cursor-pointer rounded py-3 focus-visible:outline-2 focus-visible:outline-primary">历史流程 · 需求版本 {flow.requirement_revision ?? '未知'} · {(flow.reason && reasons[flow.reason]) || label(flow.status)}</summary>
        <div className="pt-2"><StageList flow={flow} current={false} versions={versions} onDelivery={openVersion} /></div>
        </details>)}
      </details>}
      {!current && !workflow.pending_since && !execution && <p className="workflow-muted">本事项暂无自动推进记录。</p>}
    </div>
  )
}

function ProjectWorkflowTasks({ projectId, execution, context }: {
  projectId: string
  execution?: PlatformProjectBootstrap
  context: WorkflowContext
}): React.JSX.Element {
  const [tasks, setTasks] = useState<Task[]>()
  const [taskId, setTaskId] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const [retry, setRetry] = useState(0)
  const [creating, setCreating] = useState(false)
  const [saved, setSaved] = useState(false)
  const chooserId = useId()
  const formId = useId()
  const chooser = useRef<HTMLSelectElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    const unsubscribe = onContextInactive(() => controller.abort())
    void readTasks(projectId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setTasks(result)
    }).catch(() => {
      if (!controller.signal.aborted) setUnavailable(true)
    })
    return () => { unsubscribe(); controller.abort() }
  }, [projectId, retry])
  if (unavailable) return <p role="status" className="text-muted-foreground">
    暂时无法读取项目事项。
    <button type="button" className="ml-2 text-primary underline" onClick={() => { setUnavailable(false); setRetry((value) => value + 1) }}>重试</button>
  </p>
  if (!tasks) return <p role="status" className="text-muted-foreground">正在读取项目事项…</p>
  const task = tasks.find((row) => row.id === taskId)
  const duplicate = new Set<string>()
  const names = new Set<string>()
  for (const entry of tasks) {
    if (names.has(entry.title)) duplicate.add(entry.title)
    names.add(entry.title)
  }
  const canWrite = execution?.project.id === projectId && !remoteContext()
  return (
    <div className="grid min-w-0 gap-5">
      <div className="grid gap-1.5">
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-2">
          <label htmlFor={chooserId} className="font-medium">项目事项</label>
          {canWrite && <button type="button" aria-expanded={creating} aria-controls={formId}
            className="platform-workflow-quiet-button"
            onClick={() => { setSaved(false); setCreating(!creating) }}>
            <Plus size={16} aria-hidden="true" />新建事项
          </button>}
        </div>
        <select id={chooserId} ref={chooser} className="platform-workflow-field"
          value={taskId} onChange={(event) => { setSaved(false); setTaskId(event.target.value) }}>
          <option value="">{tasks.length ? '请选择事项' : '此项目还没有事项'}</option>
          {tasks.map((task) => <option key={task.id} value={task.id}>
            {task.title}{duplicate.has(task.title) && ' · ' + task.id.slice(0, 8)}
          </option>)}
        </select>
      </div>
      {canWrite && <div id={formId} hidden={!creating}>
        <Suspense fallback={<p role="status" className="text-muted-foreground">正在打开表单…</p>}>
          <CreateWorkflowTask projectId={projectId} onCreated={(created) => {
            setTasks((rows) => [...(rows ?? []), created])
            setTaskId(created.id)
            setCreating(false)
            setSaved(true)
            chooser.current?.focus()
          }} />
        </Suspense>
      </div>}
      {saved && <p role="status" className="sr-only">事项与需求已保存。</p>}
      {task && <WorkflowProgress key={task.id} projectId={projectId} task={task} context={context}
        execution={canWrite ? execution : undefined} />}
    </div>
  )
}

export function PlatformTaskWorkflow({ projectId, execution }: {
  projectId: string
  execution?: PlatformProjectBootstrap
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const expandButton = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [drafts] = useState(() => new FeedbackDrafts())
  const [requests] = useState<DecisionRequests>(() => new Map())
  const [pending] = useState<Map<string, PendingAutomation>>(() => new Map())
  const [expired, setExpired] = useState(false)
  const clear = useCallback(() => {
    drafts.clear()
    requests.clear()
    pending.clear()
    setExpired(true)
    setOpen(false)
  }, [drafts, requests, pending])
  useEffect(() => {
    const onStorage = (event: StorageEvent) => { if (event.key === 'ce.remote.session-change') clear() }
    window.addEventListener('storage', onStorage)
    window.addEventListener('ce-account-changed', clear)
    window.addEventListener('pagehide', clear)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('ce-account-changed', clear)
      window.removeEventListener('pagehide', clear)
      drafts.clear()
      requests.clear()
      pending.clear()
    }
  }, [clear, drafts, pending, requests, execution?.runtime.environmentId])
  const context = { drafts, requests, pending, onUnauthorized: clear }
  const resize = () => {
    setExpanded(!expanded)
    requestAnimationFrame(() => (expanded ? expandButton.current : heading.current)?.focus({ preventScroll: true }))
  }
  return (
    <Sheet open={open} onOpenChange={(next) => { setOpen(next); if (!next) setExpanded(false) }}>
      <Dialog.Trigger asChild>
        <button type="button" className="flex shrink-0 items-center gap-1.5 rounded-md border border-border/70 px-2.5 py-1.5 text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary">
          <GitPullRequest size={15} aria-hidden="true" />任务流水线
        </button>
      </Dialog.Trigger>
      <SheetContent className="platform-task-workflow" data-expanded={expanded} overlayClassName="platform-task-workflow-overlay" showCloseButton={false}>
        <SheetHeader className="flex-row items-center justify-between gap-1 border-b border-border/60 px-5 py-3 sm:px-6">
          <div><SheetTitle ref={heading} tabIndex={-1} className="text-[22px]">任务流水线</SheetTitle><SheetDescription className="sr-only">{execution && !remoteContext()
            ? '选择项目事项和本机工作树，手动发起自动推进。' : '选择项目事项，查看自动推进阶段与证据。'}</SheetDescription></div>
          <button type="button" ref={expandButton} className="platform-workflow-quiet-button ml-auto"
            aria-label={expanded ? '返回精简视图' : '展开大视图'} aria-pressed={expanded} onClick={resize}>
            {expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          </button>
          <SheetClose type="button" className="platform-workflow-quiet-button w-11 justify-center" aria-label="关闭任务流水线"><X size={19} aria-hidden="true" /></SheetClose>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
          {expired && <p role="alert" className="workflow-row">操作身份已变化，请重新核对。
            <button type="button" className="workflow-link" onClick={() => setExpired(false)}>知道了</button>
          </p>}
          {open && !expired && <ProjectWorkflowTasks key={execution?.runtime.environmentId ?? 'readonly'}
            projectId={projectId} execution={execution} context={context} />}
        </div>
      </SheetContent>
    </Sheet>
  )
}
