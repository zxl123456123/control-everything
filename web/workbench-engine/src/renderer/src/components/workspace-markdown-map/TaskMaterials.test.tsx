// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { PlatformProjectContext } from '@/web/platform-project-context'
import type { PlatformProjectBootstrap } from '@/web/platform-project-bootstrap'
import { contextFetch, remoteContext } from '@/web/remote-context'
import { openMarkdownMapClient, type MarkdownMapClient } from '@/runtime/markdown-map-client'
import { TaskMaterials, type TaskBookmark } from './TaskMaterials'
import WorkspaceMarkdownMap from './WorkspaceMarkdownMap'
import type { IndexedTask } from './TaskMaterialsApi'

vi.mock('@/web/remote-context', () => ({ contextFetch: vi.fn(), remoteContext: vi.fn() }))
vi.mock('@/runtime/markdown-map-client', () => ({ openMarkdownMapClient: vi.fn() }))
vi.mock('@/store', () => ({ useAppStore: { getState: vi.fn() } }))
vi.mock('../editor/MarkdownPreview', () => ({
  default: ({ content }: { content: string }) => <article>{content}</article>
}))

const client = (tree = 'repo::A') =>
  ({
    repoId: 'repo',
    worktreeId: tree,
    scopeKey: 'host/' + tree,
    rootPath: '/fixture',
    treeLabel: tree,
    runtimeId: 'runtime',
    context: {
      expectedExecutionHostId: 'local',
      target: { kind: 'environment', environmentId: 'env' }
    }
  }) as MarkdownMapClient
const project = {
  project: { id: 'project' },
  runtime: { environmentId: 'env' },
  target: { repoId: 'repo' }
} as PlatformProjectBootstrap
const task: IndexedTask = {
  id: 'build',
  title: '样例任务',
  processKind: 'development',
  entryPath: 'docs/current/entry.md',
  currentStepId: 'a2',
  steps: [
    { id: 'a1', stage: 'HLPlan', attempt: 1 },
    { id: 'a2', stage: 'HLPlan', attempt: 2 },
    { id: 'impl', stage: 'Impl', attempt: 1 }
  ],
  materials: [
    { id: 'old', stepId: 'a1', role: 'artifact', path: 'docs/current/earlier.md', version: 'H1' },
    { id: 'plan', stepId: 'a2', role: 'artifact', path: 'docs/current/plan.md', version: 'H2' },
    {
      id: 'review',
      stepId: 'a2',
      role: 'review',
      path: 'docs/current/review.md',
      reviewOf: 'plan',
      verdict: 'REVISE',
      sha256: '1234'
    }
  ]
}
const index = (tasks: IndexedTask[]) => ({ indexDigest: 'index', tasks, diagnostics: [] })
const res = (input: unknown, status = 200) => new Response(JSON.stringify(input), { status })
function TaskView({ tree }: { tree: MarkdownMapClient }) {
  const [bookmark, setBookmark] = useState<TaskBookmark | null>(null)
  return <TaskMaterials client={tree} bookmark={bookmark} setBookmark={setBookmark} />
}
const component = (tree = client(), bootstrap = project) => (
  <PlatformProjectContext.Provider value={bootstrap}>
    <TaskView tree={tree} key={tree.scopeKey} />
  </PlatformProjectContext.Provider>
)
function mockHost(
  onRequest: (action: string, body: Record<string, string>) => Response | Promise<Response>
) {
  vi.mocked(contextFetch).mockImplementation(async (url, init) => {
    if (url === '/api/bootstrap') return res({ csrf_token: 'local-csrf' })
    expect(init?.method).toBe('POST')
    expect((init?.headers as Record<string, string>)['X-Session-CSRF']).toBe('local-csrf')
    return onRequest(String(url).split('/').pop()!, JSON.parse(String(init?.body)))
  })
}

function materialButton(id: string) {
  return waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-task-material="' + id + '"]')
    expect(button).toBeTruthy()
    return button!
  })
}

beforeEach(() => {
  vi.mocked(contextFetch).mockReset()
  vi.mocked(remoteContext).mockReset().mockReturnValue(null)
})
afterEach(cleanup)

function mountMap(list: MarkdownMapClient['list']) {
  const bound = {
    ...client(),
    list,
    call: vi.fn().mockResolvedValue({}),
    readBytes: vi.fn().mockRejectedValue(new Error('ENOENT: absent'))
  }
  vi.mocked(openMarkdownMapClient).mockResolvedValue(bound)
  return render(
    <PlatformProjectContext.Provider value={project}>
      <WorkspaceMarkdownMap worktreeId={bound.worktreeId} onClose={vi.fn()} />
    </PlatformProjectContext.Provider>
  )
}

it('opens the indexed feature even when ordinary discovery is unavailable', async () => {
  mockHost(() => res(index([task])))
  const list = vi.fn().mockRejectedValue(new Error('目录无法读取'))
  mountMap(list)
  expect(await screen.findByText(task.title)).toBeTruthy()
  expect(list).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '文件与主题', exact: true }))
  expect(await screen.findByText('目录无法读取')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '功能文档', exact: true }))
  expect(await screen.findByText(task.title)).toBeTruthy()
})

it('opens ordinary files for a missing index and can discover a subsequently registered feature', async () => {
  let present = false
  mockHost(() => (present ? res(index([task])) : res({ reason: 'task_index_missing' }, 404)))
  mountMap(vi.fn().mockResolvedValue([]))
  expect(await screen.findByText('这棵工作树还没有任务索引。')).toBeTruthy()
  expect(await screen.findByRole('region', { name: '资料关系图' })).toBeTruthy()
  present = true
  fireEvent.click(screen.getByRole('button', { name: '功能文档', exact: true }))
  expect(await screen.findByText(task.title)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '刷新功能索引' }))
  expect(await screen.findByText(task.title)).toBeTruthy()
})

it('does not replace a manually chosen directory with a late feature discovery', async () => {
  const late = Promise.withResolvers<Response>()
  mockHost(() => late.promise)
  mountMap(vi.fn().mockResolvedValue([]))
  fireEvent.click(await screen.findByRole('button', { name: '文件与主题', exact: true }))
  await screen.findByRole('region', { name: '资料关系图' })
  await act(async () => late.resolve(res(index([task]))))
  expect(screen.queryByText(task.title)).toBeNull()
  expect(
    screen.getByRole('button', { name: '文件与主题', exact: true }).getAttribute('aria-pressed')
  ).toBe('true')
})

it('restores the chosen task and stage after file discovery without restoring its reader', async () => {
  const second = { ...task, id: 'other', title: '另一任务', currentStepId: 'impl' }
  let lists = 0
  let reads = 0
  mockHost((action) => {
    if (action === 'list') {
      lists++
      return res(index([task, second]))
    }
    reads++
    return res({
      relativePath: 'docs/current/plan.md',
      sha256: '4567',
      indexDigest: 'index',
      text: '# 原文'
    })
  })
  const discovery = Promise.withResolvers<Awaited<ReturnType<MarkdownMapClient['list']>>>()
  mountMap(() => discovery.promise)
  fireEvent.click(await screen.findByRole('button', { name: /另一任务/ }))
  fireEvent.click(screen.getByRole('button', { name: '高层设计' }))
  fireEvent.click(await materialButton('plan'))
  await screen.findByText('# 原文')
  const files = screen.getByRole('button', { name: '文件与主题' })
  const features = screen.getByRole('button', { name: '功能文档' })
  const tree = screen.getByText('repo::A')
  expect(tree.parentElement?.title).toBe('/fixture')
  files.focus()
  fireEvent.click(files)
  await screen.findByText('正在读取 Markdown 文档…')
  expect(document.activeElement).toBe(files)
  await act(async () => discovery.resolve([]))
  await screen.findByRole('region', { name: '资料关系图' })
  expect(document.activeElement).toBe(files)
  expect(tree.isConnected).toBe(true)
  features.focus()
  fireEvent.click(features)
  await screen.findByRole('heading', { name: '另一任务' })
  expect(screen.getByRole('button', { name: '高层设计' }).getAttribute('aria-pressed')).toBe('true')
  expect(document.activeElement).toBe(features)
  expect(screen.queryByText('# 原文')).toBeNull()
  expect([lists, reads]).toEqual([2, 1])
  fireEvent.click(screen.getByRole('button', { name: '全部功能' }))
  fireEvent.click(files)
  fireEvent.click(features)
  expect(await screen.findByRole('heading', { name: '选择功能' })).toBeTruthy()
})

it('discards the previous stage on digest change, manual refresh and stale material reload', async () => {
  let digest = 'first'
  const build = {
    ...task,
    materials: [
      ...task.materials,
      { id: 'receipt', stepId: 'impl', role: 'evidence', path: 'docs/receipt.md' }
    ]
  }
  mockHost((action) =>
    action === 'list'
      ? res({ ...index([build]), indexDigest: digest })
      : res({ reason: 'task_index_changed' }, 409)
  )
  mountMap(vi.fn().mockResolvedValue([]))
  const implementation = () => screen.getByRole('button', { name: '实施' })
  const currentStage = () =>
    document.querySelector('[data-feature-stage="HLPlan"]')?.getAttribute('aria-pressed')
  await screen.findByRole('heading', { name: task.title })
  fireEvent.click(implementation())
  fireEvent.click(screen.getByRole('button', { name: '文件与主题' }))
  digest = 'second'
  fireEvent.click(screen.getByRole('button', { name: '功能文档' }))
  await screen.findByRole('heading', { name: task.title })
  expect(currentStage()).toBe('true')
  fireEvent.click(implementation())
  fireEvent.click(screen.getByRole('button', { name: '刷新功能索引' }))
  await screen.findByRole('heading', { name: task.title })
  expect(currentStage()).toBe('true')
  fireEvent.click(implementation())
  fireEvent.click(await materialButton('receipt'))
  await screen.findByText('任务索引已更新，请重新选择材料。')
  expect(currentStage()).toBe('true')
})

it('selects among tasks, distinguishes two rounds, opens a scoped review, and restores focus after reading', async () => {
  const requests: Array<[string, Record<string, string>]> = []
  mockHost((action, body) => {
    requests.push([action, body])
    if (action === 'list') return res(index([task, { ...task, id: 'other', title: '另一任务' }]))
    return res({
      relativePath: 'docs/current/' + body.material_id + '.md',
      sha256: '4567',
      indexDigest: 'index',
      text: body.material_id === 'review' ? '# 正文' : '# 受审原文'
    })
  })
  render(component())
  fireEvent.click(await screen.findByRole('button', { name: /样例任务/ }))
  expect(document.querySelectorAll('[data-feature-stage="HLPlan"]')).toHaveLength(1)
  expect(document.querySelector('[data-feature-stage="Impl"]')).toBeTruthy()
  expect(requests.map((r) => r[0])).toEqual(['list'])
  const source = await materialButton('review')
  fireEvent.click(source)
  expect((await screen.findByRole('article')).textContent).toBe('# 正文')
  expect(screen.getByText('当前文件与登记版本不同')).toBeTruthy()
  expect(screen.getByText('评审对象 · plan.md · H2')).toBeTruthy()
  expect(screen.getByText('索引记录 · 退修')).toBeTruthy()
  expect(requests[1]).toEqual([
    'read',
    {
      project_id: 'project',
      repo_id: 'repo',
      environment_id: 'env',
      runtime_id: 'runtime',
      worktree_id: 'repo::A',
      task_id: 'build',
      material_id: 'review',
      index_digest: 'index'
    }
  ])
  fireEvent.click(screen.getByRole('button', { name: '全屏阅读' }))
  fireEvent.click(screen.getByRole('button', { name: '评审对象 · plan.md · H2' }))
  expect(await screen.findByText('# 受审原文')).toBeTruthy()
  expect(screen.queryByText('# 正文')).toBeNull()
  expect(screen.getByRole('button', { name: '退出全屏' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '文章目录' }))
  const reader = screen.getByRole('complementary', { name: '文档预览' })
  fireEvent.keyDown(reader, { key: 'Escape' })
  expect(screen.getByRole('button', { name: '文章目录' }).getAttribute('aria-expanded')).toBe(
    'false'
  )
  fireEvent.keyDown(reader, { key: 'Escape' })
  expect(screen.getByRole('button', { name: '全屏阅读' })).toBeTruthy()
  fireEvent.keyDown(reader, { key: 'Escape' })
  await waitFor(() =>
    expect(
      document.activeElement?.matches('[data-task-material="plan"],[data-feature-open="plan"]')
    ).toBe(true)
  )
  expect(screen.queryByRole('article')).toBeNull()
})

it('refocuses the reader when opening another material at the same path without leaving fullscreen', async () => {
  const sharedPath = 'docs/current/decision.md'
  const shared = {
    ...task,
    materials: task.materials.map((material) => ({ ...material, path: sharedPath }))
  }
  mockHost((action) =>
    action === 'list'
      ? res(index([shared]))
      : res({
          relativePath: sharedPath,
          sha256: '1234',
          indexDigest: 'index',
          text: '# 同一文件'
        })
  )
  const view = render(component())
  await screen.findByRole('heading', { name: task.title })
  fireEvent.click(view.container.querySelector('[data-task-material="review"]')!)
  await screen.findByText('# 同一文件')
  fireEvent.click(screen.getByRole('button', { name: '全屏阅读' }))
  const link = screen.getByRole('button', { name: /评审对象/ })
  link.focus()
  fireEvent.click(link)
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭预览' }))
  )
  expect(screen.getByRole('button', { name: '退出全屏' })).toBeTruthy()
})

it('removes the old selection synchronously across trees and ignores its late document', async () => {
  const old = Promise.withResolvers<Response>()
  mockHost((action, body) =>
    action === 'list'
      ? body.worktree_id === 'repo::A'
        ? res(index([task]))
        : res({ reason: 'task_index_missing' }, 404)
      : old.promise
  )
  const view = render(component())
  fireEvent.click(await materialButton('review'))
  await waitFor(() =>
    expect(vi.mocked(contextFetch).mock.calls.some(([url]) => String(url).endsWith('/read'))).toBe(
      true
    )
  )
  view.rerender(component(client('repo::B')))
  expect(screen.queryByText(task.title)).toBeNull()
  expect(screen.queryByRole('complementary')).toBeNull()
  await act(async () =>
    old.resolve(
      res({
        relativePath: 'docs/current/review.md',
        sha256: '1234',
        indexDigest: 'index',
        text: 'retired'
      })
    )
  )
  expect(await screen.findByText('这棵工作树还没有任务索引。')).toBeTruthy()
  expect(screen.queryByText('retired')).toBeNull()
})

it('reloads a changed index and clears document metadata that no longer has a valid binding', async () => {
  let reads = 0
  mockHost((action) =>
    action === 'list'
      ? res(index(++reads === 1 ? [task] : []))
      : res({ reason: 'task_index_changed' }, 409)
  )
  render(component())
  fireEvent.click(await materialButton('plan'))
  expect(await screen.findByText('这棵工作树尚未登记功能。')).toBeTruthy()
  expect(screen.queryByText(task.title)).toBeNull()
  expect(screen.getByText('任务索引已更新，请重新选择材料。')).toBeTruthy()
})

it.each([
  ['route_not_found', 404, '当前宿主尚未提供任务材料读取接口。'],
  ['task_index_unsupported', 422, '此任务索引版本暂不支持。'],
  ['task_index_invalid', 422, '任务索引格式有误，请检查索引记录。'],
  ['local_control_required', 403, '任务材料仅在已验证的本机项目中可读。']
])('distinguishes host error %s', async (code, status, text) => {
  mockHost(() => res({ reason: code }, Number(status)))
  render(component())
  expect(await screen.findByText(String(text))).toBeTruthy()
})

it('does not fetch credentials, private titles or paths on remote or mismatched scopes', () => {
  vi.mocked(remoteContext).mockReturnValue({ context: 'remote', scope: 'remote' })
  const view = render(component())
  expect(screen.getByText('任务材料仅在已验证的本机项目中可读。')).toBeTruthy()
  vi.mocked(remoteContext).mockReturnValue(null)
  view.rerender(component(client(), { ...project, target: { repoId: 'other' } }))
  view.rerender(
    component({
      ...client(),
      context: { ...client().context, expectedExecutionHostId: 'ssh:elsewhere' }
    })
  )
  expect(contextFetch).not.toHaveBeenCalled()
})
