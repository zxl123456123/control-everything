import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpenCheck,
  Braces,
  CalendarCheck,
  CheckCheck,
  ChevronRight,
  FileCheck2,
  FileText,
  Folder,
  Layers,
  Lightbulb,
  ListTree,
  PackageCheck,
  Search,
  ShieldCheck,
  X
} from 'lucide-react'
import type { IndexedMaterial, IndexedTask } from './TaskMaterialsApi'
import { coverDocument, groupFeatureStages, type StageDocument } from './feature-document-stages'
import './FeatureDocumentMap.css'

const icons = new Map([
  ['Init', Folder],
  ['Research', Search],
  ['Brainstorming', Lightbulb],
  ['HLPlan', Layers],
  ['Review(HL)', ShieldCheck],
  ['Readiness', CalendarCheck],
  ['LWPlan', FileText],
  ['Review(LW)', FileCheck2],
  ['Impl', Braces],
  ['Review(Impl)', CheckCheck],
  ['Archive', PackageCheck]
])
const roleLabels = new Map(
  Object.entries({
    artifact: '产物',
    plan: '方案',
    document: '文档',
    primary: '主文档',
    supplement: '配套说明',
    review: '评审',
    reference: '参考依据',
    evidence: '验收证据'
  })
)
const verdicts = new Map(
  Object.entries({
    pass: '通过',
    passed: '通过',
    revise: '退修',
    rejected: '退回',
    pending: '待评审'
  })
)
type RenderReader = (
  material: IndexedMaterial,
  close: () => void,
  selectRelated: (related: IndexedMaterial) => void
) => ReactNode

function MaterialCard({
  file,
  cover,
  confirmed = false,
  open
}: {
  file: StageDocument
  cover: boolean
  confirmed?: boolean
  open: (material: IndexedMaterial, origin: HTMLButtonElement) => void
}) {
  const { material, step } = file
  const verdict =
    material.verdict && (verdicts.get(material.verdict.toLowerCase()) || material.verdict)
  const label = material.path.split('/').at(-1)
  const role =
    material.role === 'primary' && !confirmed
      ? '文档'
      : roleLabels.get(material.role) || material.role
  return (
    <button
      className={cover ? 'fd-cover' : 'fd-file'}
      data-task-material={material.id}
      title={material.path}
      onClick={(event) => open(material, event.currentTarget)}
    >
      <span className="fd-file-icon">
        <FileText size={cover ? 20 : 16} />
      </span>
      {verdict && (
        <small className="fd-verdict" data-result={verdict}>
          {verdict}
        </small>
      )}
      <span className="fd-file-title">
        {material.version ? role + ' · ' + material.version : label}
      </span>
      <span className="fd-file-meta">
        {material.version ? label : role} · 第 {step.attempt} 轮
      </span>
      {cover ? (
        <span className="fd-read">
          阅读原文 <ArrowUpRight size={15} />
        </span>
      ) : (
        <ChevronRight className="fd-arrow" size={14} />
      )}
    </button>
  )
}

export function FeatureDocumentMap({
  task,
  back,
  initialStage,
  onStageChange,
  renderReader
}: {
  task: IndexedTask
  back?: () => void
  initialStage?: string
  onStageChange?: (stage: string) => void
  renderReader: RenderReader
}) {
  const { stages, current } = useMemo(() => groupFeatureStages(task), [task])
  const initial = current || stages.find((stage) => stage.files.length)?.kind || stages[0]?.kind
  const [kind, setKind] = useState(initialStage ?? initial)
  const active =
    stages.find((stage) => stage.kind === kind) || stages.find((stage) => stage.kind === initial)
  const choice = active && coverDocument(active, task.currentStepId)
  const cover = choice?.file
  const [openPanel, setOpenPanel] = useState(false)
  const [reading, setReading] = useState<IndexedMaterial | null>(null)
  const surface = useRef<HTMLElement>(null)
  const origin = useRef<HTMLButtonElement | null>(null)
  const dismiss = useRef<HTMLButtonElement>(null)

  function stageButton(stage?: string) {
    if (!stage) return null
    return surface.current?.querySelector<HTMLButtonElement>(
      '[data-feature-stage="' + CSS.escape(stage) + '"]'
    )
  }
  function inspect(stage: string) {
    setKind(stage)
    onStageChange?.(stage)
    setReading(null)
    setOpenPanel(true)
    requestAnimationFrame(() => {
      if (dismiss.current?.getClientRects().length) dismiss.current.focus({ preventScroll: true })
    })
  }
  function read(material: IndexedMaterial, button: HTMLButtonElement) {
    origin.current = button
    setReading(material)
  }
  function related(material: IndexedMaterial) {
    const step = task.steps.find((item) => item.id === material.stepId)
    if (step) {
      origin.current = null
      setKind(step.stage)
      onStageChange?.(step.stage)
      setOpenPanel(true)
      setReading(material)
    }
  }
  function closeReader() {
    const id = reading?.id
    setReading(null)
    requestAnimationFrame(() => {
      const linked =
        id &&
        surface.current?.querySelector<HTMLButtonElement>(
          '[data-task-material="' + CSS.escape(id) + '"]'
        )
      const target = origin.current?.isConnected
        ? origin.current
        : linked || stageButton(active?.kind)
      if (target) target.focus()
    })
  }
  function closePanel() {
    setOpenPanel(false)
    requestAnimationFrame(() => stageButton(active?.kind)?.focus())
  }

  return (
    <section className="feature-document-map" ref={surface} aria-label="功能文档导图">
      <div
        className={
          'fd-board' + (reading ? ' fd-reading' : '') + (openPanel ? ' fd-panel-open' : '')
        }
      >
        <div className="fd-canvas">
          <div className="fd-tools">
            {back && (
              <button onClick={back}>
                <ArrowLeft size={15} />
                全部功能
              </button>
            )}
            <span>
              <ListTree size={15} />
              按开发阶段查看
            </span>
          </div>
          <div className="fd-graph">
            <h2 className="fd-root" title={task.title}>
              <Folder size={18} />
              <span>{task.title}</span>
            </h2>
            {stages.length > 0 && (
              <ol className="fd-stages" aria-label="开发阶段">
                {stages.map((stage) => {
                  const Icon =
                    (task.processKind === 'development' && icons.get(stage.kind)) || Layers
                  const selected = active?.kind === stage.kind
                  const snapshot = current === stage.kind
                  return (
                    <li key={stage.kind}>
                      <button
                        className="fd-stage"
                        data-feature-stage={stage.kind}
                        aria-pressed={selected}
                        aria-current={snapshot ? 'step' : undefined}
                        title={stage.title + (!stage.steps.length ? ' · 暂无登记' : '')}
                        data-empty={!stage.steps.length || undefined}
                        onClick={() => inspect(stage.kind)}
                      >
                        <Icon size={16} />
                        <span className="fd-title">{stage.title}</span>
                        {snapshot && <small title="本机索引登记的当前阶段">当前</small>}
                        <ChevronRight className="fd-arrow" size={14} />
                      </button>
                      {selected && cover && (
                        <button
                          className="fd-leaf"
                          data-feature-open={cover.material.id}
                          title={cover.material.path}
                          aria-label={'打开' + stage.title + '文档：' + cover.material.path}
                          onClick={(event) => read(cover.material, event.currentTarget)}
                        >
                          <FileText size={16} />
                        </button>
                      )}
                    </li>
                  )
                })}
              </ol>
            )}
          </div>
          {!stages.length && <p className="fd-blank">尚未登记开发阶段</p>}
        </div>
        {reading
          ? renderReader(reading, closeReader, related)
          : active && (
              <aside
                className="fd-documents"
                aria-label="阶段文档"
                onKeyDown={(event) => {
                  if (
                    event.key === 'Escape' &&
                    openPanel &&
                    dismiss.current?.getClientRects().length
                  ) {
                    event.stopPropagation()
                    closePanel()
                  }
                }}
              >
                <div className="fd-document-label">
                  阶段文档
                  <button ref={dismiss} onClick={closePanel} aria-label="关闭阶段文档">
                    <X size={18} />
                  </button>
                </div>
                <div key={active.kind} className="fd-selection">
                  <h3>{active.title}</h3>
                  {cover ? (
                    <>
                      <MaterialCard file={cover} cover confirmed={choice?.confirmed} open={read} />
                      {active.files.length > 1 && (
                        <>
                          <h4>其他材料</h4>
                          <ul className="fd-files">
                            {active.files
                              .filter((file) => file !== cover)
                              .map((file) => (
                                <li key={file.material.id}>
                                  <MaterialCard file={file} cover={false} open={read} />
                                </li>
                              ))}
                          </ul>
                        </>
                      )}
                    </>
                  ) : (
                    <p className="fd-blank">
                      <BookOpenCheck size={19} />
                      {active.steps.length ? '此阶段尚无登记文档' : '此阶段暂无登记'}
                    </p>
                  )}
                </div>
              </aside>
            )}
      </div>
    </section>
  )
}
