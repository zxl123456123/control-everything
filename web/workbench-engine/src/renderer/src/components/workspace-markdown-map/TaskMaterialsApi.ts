import { z } from 'zod'
import { contextFetch, remoteContext } from '@/web/remote-context'
import type { PlatformProjectBootstrap } from '@/web/platform-project-bootstrap'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'

const stepSchema = z.object({
  id: z.string(),
  stage: z.string(),
  attempt: z.number().int().positive(),
  label: z.string().optional()
})
const materialSchema = z.object({
  id: z.string(),
  stepId: z.string(),
  role: z.string(),
  path: z.string(),
  version: z.string().optional(),
  reviewOf: z.string().optional(),
  verdict: z.string().optional(),
  sha256: z.string().optional(),
  evidencePath: z.string().optional()
})
const taskSchema = z.object({
  id: z.string(),
  title: z.string(),
  processKind: z.string(),
  entryPath: z.string(),
  currentStepId: z.string().optional(),
  steps: z.array(stepSchema),
  materials: z.array(materialSchema)
})
const indexSchema = z.object({
  indexDigest: z.string(),
  tasks: z.array(taskSchema),
  diagnostics: z.array(z.string())
})
const documentSchema = z.object({
  text: z.string(),
  relativePath: z.string(),
  sha256: z.string(),
  indexDigest: z.string()
})
export type TaskIndex = z.infer<typeof indexSchema>
export type IndexedTask = z.infer<typeof taskSchema>
export type IndexedMaterial = z.infer<typeof materialSchema>
export type IndexedStep = z.infer<typeof stepSchema>
export type MaterialDocument = z.infer<typeof documentSchema>

export function materialScope(
  client: MarkdownMapClient,
  project: PlatformProjectBootstrap | null | undefined
) {
  if (
    remoteContext() ||
    !project ||
    client.repoId !== project.target.repoId ||
    client.context.expectedExecutionHostId !== 'local' ||
    client.context.target.kind !== 'environment' ||
    client.context.target.environmentId !== project.runtime.environmentId ||
    !client.runtimeId
  )
    return null
  return {
    project_id: project.project.id,
    repo_id: client.repoId,
    worktree_id: client.worktreeId,
    environment_id: project.runtime.environmentId,
    runtime_id: client.runtimeId
  }
}
export type MaterialScope = NonNullable<ReturnType<typeof materialScope>>

const messages: Record<string, string> = {
  task_index_missing: '这棵工作树还没有任务索引。',
  task_index_unsupported: '此任务索引版本暂不支持。',
  task_index_invalid: '任务索引格式有误，请检查索引记录。',
  local_control_required: '任务材料仅在已验证的本机项目中可读。',
  material_forbidden: '当前文件没有读取权限。',
  material_scope_changed: '工作树连接已变化，请重新打开任务材料。',
  task_index_changed: '任务索引已更新，请重新选择材料。',
  material_missing: '这份材料的原文件已不存在。',
  material_too_large: '这份材料超过预览大小上限。',
  route_not_found: '当前宿主尚未提供任务材料读取接口。'
}
export class MaterialRequestError extends Error {
  constructor(readonly code: string) {
    super(messages[code] ?? '无法读取任务材料，请重试。')
  }
}
async function request(action: 'list' | 'read', body: object, signal: AbortSignal) {
  if (remoteContext()) throw new MaterialRequestError('local_control_required')
  const options = { signal, credentials: 'same-origin' as const, cache: 'no-store' as const }
  const headers = { 'X-Session-Client': 'panel' }
  const auth = await contextFetch('/api/bootstrap', { ...options, headers })
  if (!auth.ok) throw new MaterialRequestError('local_control_required')
  const credentials = z.object({ csrf_token: z.string().min(1) }).safeParse(await auth.json())
  signal.throwIfAborted()
  if (!credentials.success || remoteContext())
    throw new MaterialRequestError('local_control_required')
  const response = await contextFetch('/api/workbench/task-materials/' + action, {
    ...options,
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'X-Session-CSRF': credentials.data.csrf_token
    },
    body: JSON.stringify(body)
  })
  const data: unknown = await response.json().catch(() => null)
  signal.throwIfAborted()
  if (!response.ok) {
    const reason = z.object({ reason: z.string() }).safeParse(data)
    throw new MaterialRequestError(
      reason.success
        ? reason.data.reason
        : response.status === 404
          ? 'route_not_found'
          : 'request_failed'
    )
  }
  return data
}
export async function listTaskMaterials(scope: MaterialScope, signal: AbortSignal) {
  const parsed = indexSchema.safeParse(await request('list', scope, signal))
  if (!parsed.success) throw new MaterialRequestError('task_index_invalid')
  return parsed.data
}
export async function readTaskMaterial(
  scope: MaterialScope,
  taskId: string,
  material: IndexedMaterial,
  indexDigest: string,
  signal: AbortSignal
) {
  const parsed = documentSchema.safeParse(
    await request(
      'read',
      {
        ...scope,
        task_id: taskId,
        material_id: material.id,
        index_digest: indexDigest
      },
      signal
    )
  )
  if (
    !parsed.success ||
    parsed.data.indexDigest !== indexDigest ||
    parsed.data.relativePath !== material.path
  )
    throw new MaterialRequestError('task_index_changed')
  return parsed.data
}
