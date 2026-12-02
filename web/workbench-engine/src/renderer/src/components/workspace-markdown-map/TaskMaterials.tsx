import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react'
import { BookOpen, ChevronRight, Files, Layers } from 'lucide-react'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
import { PlatformProjectContext } from '@/web/platform-project-context'
import MarkdownPreview from '../editor/MarkdownPreview'
import { MapReaderFrame } from './MapPreview'
import {
  listTaskMaterials,
  materialScope,
  MaterialRequestError,
  readTaskMaterial,
  type IndexedMaterial,
  type IndexedStep,
  type IndexedTask,
  type MaterialDocument,
  type MaterialScope,
  type TaskIndex
} from './TaskMaterialsApi'
import { FeatureDocumentMap } from './FeatureDocumentMap'
import './TaskMaterials.css'

const stageNames: Record<string, string> = {
  Research: '调研',
  Init: '初始化',
  Brainstorming: '头脑风暴',
  HLPlan: '高层设计',
  'Review(HL)': '架构评审',
  Readiness: '实施准备',
  LWPlan: '实施方案',
  'Review(LW)': '方案评审',
  Impl: '实施',
  'Review(Impl)': '实施审查',
  Archive: '归档'
}
const roleNames: Record<string, string> = {
  artifact: '产物',
  plan: '方案',
  document: '文档',
  primary: '主文档',
  supplement: '配套说明',
  review: '评审',
  reference: '参考依据',
  evidence: '验收证据'
}
const verdictNames: Record<string, string> = {
  passed: '通过',
  pass: '通过',
  revise: '退修',
  rejected: '退回',
  pending: '待评审'
}
const fileName = (path: string) => path.split('/').pop() || path
const stepName = (step: IndexedStep) => step.label || stageNames[step.stage] || step.stage
const roleName = (material: IndexedMaterial) => roleNames[material.role] || material.role
const message = (error: unknown) =>
  error instanceof MaterialRequestError ? error.message : '读取失败，请重试。'

function Notice({ text, retry }: { text: string; retry?: () => void }) {
  return (
    <div className="task-materials-notice" role="status">
      <Files aria-hidden size={24} />
      <span>{text}</span>
      {retry && <button onClick={retry}>重新读取</button>}
    </div>
  )
}

function MaterialReader({
  client,
  scope,
  task,
  material,
  digest,
  close,
  selectRelated,
  reload
}: {
  client: MarkdownMapClient
  scope: MaterialScope
  task: IndexedTask
  material: IndexedMaterial
  digest: string
  close: () => void
  selectRelated: (related: IndexedMaterial) => void
  reload: (notice: string) => void
}) {
  const [loaded, setLoaded] = useState<{
    material: IndexedMaterial
    document?: MaterialDocument
    error?: string
  } | null>(null)
  const document = loaded?.material === material ? loaded.document : null
  const error = loaded?.material === material ? loaded.error : null
  const [retry, setRetry] = useState(0)
  const [outline, setOutline] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setLoaded(null)
    void readTaskMaterial(scope, task.id, material, digest, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setLoaded({ material, document: result })
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        if (
          cause instanceof MaterialRequestError &&
          [
            'task_index_changed',
            'material_scope_changed',
            'local_control_required',
            'task_index_missing'
          ].includes(cause.code)
        ) {
          reload(cause.message)
        } else setLoaded({ material, error: message(cause) })
      })
    return () => controller.abort()
  }, [scope, task.id, material, digest, reload, retry])
  const step = task.steps.find((s) => s.id === material.stepId)!
  const reviewed = task.materials.find((m) => m.id === material.reviewOf)
  const changed =
    document && material.sha256 && document.sha256.toLowerCase() !== material.sha256.toLowerCase()
  const recorded =
    material.verdict && (verdictNames[material.verdict.toLowerCase()] || material.verdict)
  const metadata = (
    <div className="task-materials-metadata">
      <span>
        {stepName(step)} · 第 {step.attempt} 轮 · {roleName(material)}
        {material.version && ' · ' + material.version}
      </span>
      {reviewed && (
        <button title={reviewed.path} onClick={() => selectRelated(reviewed)}>
          评审对象 · {fileName(reviewed.path)}
          {reviewed.version && ' · ' + reviewed.version}
        </button>
      )}
      {recorded && <span>索引记录 · {recorded}</span>}
      {document && (
        <span className={changed ? 'task-materials-changed' : undefined}>
          {changed
            ? '当前文件与登记版本不同'
            : material.sha256
              ? '当前文件 · 与登记摘要一致'
              : '当前文件'}
        </span>
      )}
    </div>
  )
  return (
    <MapReaderFrame
      path={material.path}
      focusKey={material.id}
      onClose={close}
      outline={outline}
      onToggleOutline={() => setOutline((v) => !v)}
      meta={metadata}
    >
      {error ? (
        <Notice text={error} retry={() => setRetry((value) => value + 1)} />
      ) : document ? (
        <div className="md-map-preview-content">
          <MarkdownPreview
            key={material.id}
            content={document.text}
            filePath={client.rootPath.replace(/[/\\]$/, '') + '/' + material.path}
            sourceRuntimeEnvironmentId={scope.environment_id}
            sourceWorktreeId={client.worktreeId}
            scrollCacheKey={JSON.stringify([
              client.scopeKey,
              scope.project_id,
              task.id,
              material.id,
              document.sha256
            ])}
            showTableOfContents={outline}
            onCloseTableOfContents={() => setOutline(false)}
          />
        </div>
      ) : (
        <Notice text="正在读取原文…" />
      )}
    </MapReaderFrame>
  )
}

type Unavailable = (reason: string) => void

export type TaskBookmark = { indexDigest: string; taskId: string; stage?: string }
type TaskNavigation = {
  bookmark: TaskBookmark | null
  setBookmark: Dispatch<SetStateAction<TaskBookmark | null>>
}

function MaterialIndex({
  client,
  scope,
  bookmark,
  setBookmark,
  onUnavailable
}: {
  client: MarkdownMapClient
  scope: MaterialScope
  onUnavailable?: Unavailable
} & TaskNavigation) {
  const [index, setIndex] = useState<TaskIndex | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = useCallback(
    (reason: string) => {
      setIndex(null)
      setError('')
      setBookmark(null)
      setNotice(reason)
      setRevision((n) => n + 1)
    },
    [setBookmark]
  )
  useEffect(() => {
    const controller = new AbortController()
    void listTaskMaterials(scope, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setBookmark((saved) =>
          saved?.indexDigest === data.indexDigest &&
          data.tasks.some((item) => item.id === saved.taskId)
            ? saved
            : null
        )
        setIndex(data)
        if (!data.tasks.length)
          onUnavailable?.(
            [notice, ...data.diagnostics, '这棵工作树尚未登记功能。'].filter(Boolean).join(' ')
          )
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setBookmark(null)
        setError(message(cause))
        onUnavailable?.([notice, message(cause)].filter(Boolean).join(' '))
      })
    return () => controller.abort()
  }, [scope, revision, onUnavailable, notice, setBookmark])
  if (error) return <Notice text={error} retry={() => reload('')} />
  if (!index) return <Notice text="正在读取任务索引…" />
  const saved = bookmark?.indexDigest === index.indexDigest ? bookmark : null
  const task =
    index.tasks.length === 1 ? index.tasks[0] : index.tasks.find((t) => t.id === saved?.taskId)
  const navigate = (taskId: string, stage?: string) =>
    setBookmark({ indexDigest: index.indexDigest, taskId, stage })
  return (
    <section className="task-materials" aria-label="本树的任务材料">
      {notice && (
        <p role="status" className="task-materials-info">
          {notice}
        </p>
      )}
      {index.diagnostics.length > 0 && (
        <details className="task-materials-info">
          <summary>{index.diagnostics.length} 条索引提示</summary>
          <ul>
            {index.diagnostics.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </details>
      )}
      {task ? (
        <FeatureDocumentMap
          key={JSON.stringify([client.scopeKey, task.id, index.indexDigest])}
          task={task}
          initialStage={saved?.taskId === task.id ? saved.stage : undefined}
          onStageChange={(stage) => navigate(task.id, stage)}
          renderReader={(material, close, selectRelated) => (
            <MaterialReader
              client={client}
              scope={scope}
              task={task}
              material={material}
              digest={index.indexDigest}
              close={close}
              selectRelated={selectRelated}
              reload={reload}
            />
          )}
          back={index.tasks.length > 1 ? () => setBookmark(null) : undefined}
        />
      ) : index.tasks.length ? (
        <div className="task-materials-picker">
          <h3>选择功能</h3>
          <ul>
            {index.tasks.map((item) => (
              <li key={item.id}>
                <button onClick={() => navigate(item.id)} title={item.entryPath}>
                  <Layers size={18} />
                  <span>{item.title}</span>
                  <small>{item.materials.length} 项材料</small>
                  <ChevronRight size={15} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <Notice text="这棵工作树尚未登记功能。" />
      )}
    </section>
  )
}

export function TaskMaterials({
  client,
  onUnavailable,
  bookmark,
  setBookmark
}: {
  client: MarkdownMapClient
  onUnavailable?: Unavailable
} & TaskNavigation) {
  const project = useContext(PlatformProjectContext)
  const scope = useMemo(() => materialScope(client, project), [client, project])
  useEffect(() => {
    if (!scope) onUnavailable?.('任务材料仅在已验证的本机项目中可读。')
  }, [scope, onUnavailable])
  if (!scope)
    return (
      <div className="task-materials-notice" role="status">
        <BookOpen size={24} />
        任务材料仅在已验证的本机项目中可读。
      </div>
    )
  return (
    <MaterialIndex
      key={JSON.stringify([client.scopeKey, scope])}
      client={client}
      scope={scope}
      bookmark={bookmark}
      setBookmark={setBookmark}
      onUnavailable={onUnavailable}
    />
  )
}
