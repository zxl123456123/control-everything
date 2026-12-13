// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PlatformWorkspaceHeader } from './PlatformWorkspaceHeader'
import { contextFetch, remoteContext } from './remote-context'
import type { PlatformProjectBootstrap } from './platform-project-bootstrap'

const environmentId = '00000000-0000-4000-8000-000000000009'
const mockStore = vi.hoisted(() => ({ repos: [] as object[], worktreesByRepo: {} as Record<string, object[]> }))
vi.mock('@/store', () => ({ useAppStore: (select: (state: typeof mockStore) => unknown) => select(mockStore) }))

vi.mock('./remote-context', () => ({
  contextFetch: vi.fn(),
  remoteContext: vi.fn(),
  onContextInactive: () => () => {}
}))

const fetch = vi.mocked(contextFetch)
const project = 'workbench'
const execution: PlatformProjectBootstrap = {
  project: { id: project, name: '测试项目' },
  runtime: { environmentId, offer: { v: 2, scope: 'runtime', endpoint: 'ws://127.0.0.1:23456',
    deviceToken: 'temporary-fixture-token', publicKeyB64: 'host-key' } },
  target: { repoId: 'repo' },
  returnUrl: '/studio#project/workbench'
}
const row = (id: string, projectId = project) => ({ id, project_id: projectId, title: `事项 ${id}` })
const page = (projectId = project) => Response.json({ items: [row('one', projectId), row('two', projectId)], list_revision: 1, total: 2 })
const step = (kind: string, status: string, exitCode: number | null = null) => ({
  kind, status, attempt: 0, updated_at: '2026-11-20T08:00:00Z', exit_code: exitCode,
  target_sha: null, target_test_passed: null, delivery_id: null
})
const flow = (phase: string, status = 'running', reason: string | null = null) => ({
  id: 'flow-one', status, phase, reason, requirement_revision: 7, steps: [] as object[], reviews: []
})
const result = (id: string, current: ReturnType<typeof flow>) => Response.json({
  item: row(id), automation: { pending_since: null, flows: [current] }
})
const receipt = (id: string, phase = 'plan', exitCode: number | null = null) => Response.json({
  item: row(id),
  automation: { pending_since: null, flows: [{
    ...flow(phase), steps: [step('plan', exitCode === null ? 'running' : 'completed', exitCode)]
  }] }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  fetch.mockReset()
  vi.mocked(remoteContext).mockReset().mockReturnValue(null)
  mockStore.repos = []
  mockStore.worktreesByRepo = {}
})

async function openTasks(): Promise<HTMLSelectElement> {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '任务流水线' })))
  return screen.getByRole<HTMLSelectElement>('combobox', { name: '项目事项' })
}

it('keeps one task while expanding and drops actions for stale questions or account changes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let latest = 'one'
  const task = { ...row('one'), revision: 7, progress_revision: 1 }
  const detail = () => ({
    item: task, automation: { pending_since: null, flows: [{
      ...flow('plan_review', 'waiting_user'), flow_revision: 5, step_id: latest, steps: [step('plan_review', 'completed')]
    }] }
  })
  fetch.mockImplementation(async input => {
    const url = String(input)
    if (url.startsWith('/api/workspace/items?')) return Response.json({
      items: [{ ...task, state: 'todo' }], list_revision: 1, total: 1
    })
    if (url.endsWith('/candidates')) return Response.json({ task_id: task.id, comparison: null })
    if (url.endsWith('/automation-decision')) return Response.json({
      ref: { task_id: task.id, project_id: project, flow_id: 'flow-one', step_id: 'one', delivery_id: null,
        grant_ref: 'grant', wait_ref: 'wait', kind: 'release', flow_revision: 5, brief_revision: 3,
        requirement_revision: 7, expected_revision: 7, progress_revision: 1, plan_hash: 'first-plan' },
      kind: 'release', question: '确认方案', options: [], actions: ['release']
    })
    return Response.json(detail())
  })
  render(<PlatformWorkspaceHeader projectId={project} execution={execution} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: task.id } }))
  expect(screen.getByRole('button', { name: '按这版开始实施' })).toBeTruthy()
  expect(chooser.selectedOptions[0].textContent).not.toContain('待办')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '展开大视图' })))
  expect(chooser.value).toBe(task.id)
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/automation-decision'))).toHaveLength(1)
  latest = 'second'
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.queryByRole('button', { name: '按这版开始实施' })).toBeNull()
  await act(async () => window.dispatchEvent(new Event('ce-account-changed')))
  expect(screen.queryByRole('combobox', { name: '项目事项' })).toBeNull()
  expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true)
})

it.each(['desktop', 'feishu', 'status', 'poll', 'denied', 'mismatch', 'finished', 'changed'])('keeps only the authorized answer after %s', async (mode) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const first = {
    task_id: 'one', project_id: project, flow_id: 'flow-one', step_id: 'step-one', delivery_id: null,
    grant_ref: 'grant-one', wait_ref: 'wait-one', kind: 'plan_choice', flow_revision: 5, brief_revision: 3,
    requirement_revision: 7, expected_revision: 7, progress_revision: 1
  }
  const next = { ...first, step_id: 'step-two', grant_ref: 'grant-two', wait_ref: 'wait-two', flow_revision: 6 }
  const winner = mode === 'desktop' ? '桌面已选择「先做晚刊」' : '飞书已选择「先做晨报」'
  const writes: Record<string, unknown>[] = []
  const finished = mode === 'finished' || mode === 'changed'
  const passive = finished || ['poll', 'denied', 'mismatch'].includes(mode)
  let publicResult = '已选择方案'
  const reads: (string | null)[] = []
  let sent = false
  let staleRead: ((response: Response) => void) | undefined
  let startDelayedPoll = false
  fetch.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.startsWith('/api/workspace/items?')) return page()
    if (url.endsWith('/candidates')) return Response.json({ task_id: 'one', comparison: null })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (url.endsWith('/identity')) {
      const { action } = JSON.parse(String(init?.body))
      if (action === 'begin') return Response.json({ challenge_id: 'proof', code: '987654', expires_at: '2099-01-01T00:00:00Z' })
      return Response.json(action === 'redeem' ? { ticket: 'ticket-one' } : { closed: true })
    }
    if (url.endsWith('/status')) return Response.json({ ref: first, disposition: 'handled', latest_result: winner })
    if (url.endsWith('/automation-decision') && init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)))
      sent = true
      if (mode === 'status') throw new Error('lost reply')
      return Response.json({ ref: first, disposition: mode === 'desktop' ? 'applied' : 'handled', latest_result: winner },
        { status: mode === 'desktop' ? 200 : 409 })
    }
    const ref = sent ? next : first
    if (url.endsWith('/automation-decision')) {
      const oldTicket = new Headers(init?.headers).get('X-CE-Decision-Session')
      reads.push(oldTicket)
      if (passive && sent && oldTicket) {
        if (mode === 'denied') return new Response(null, { status: 403 })
        return Response.json({ ref: null, kind: 'none', question: '', options: [], actions: [], latest_result: winner,
          prior_ref: { task_id: first.task_id, wait_ref: first.wait_ref,
            grant_ref: mode === 'mismatch' ? 'other-grant' : first.grant_ref } })
      }
      if (finished && sent) return Response.json({
        ref: null, kind: 'none', question: '', options: [], actions: [], latest_result: publicResult
      })
      if (passive && !oldTicket) return Response.json({
        ref, kind: ref.kind, question: '', options: [], actions: ['identify'], latest_result: sent ? '已选择方案' : null
      })
      if (oldTicket && startDelayedPoll) {
        if (sent) return new Response(null, { status: 403 })
        return new Promise((resolve) => { staleRead = resolve })
      }
      return Response.json({
        ref, kind: ref.kind, question: sent ? '下一步在哪里展示？' : '先做哪一版？',
        options: sent ? [{ id: 'a', label: '标题', impact: '直接显示' }, { id: 'b', label: '详情', impact: '按需查看' }]
          : [{ id: 'a', label: '先做晨报', impact: '早间' }, { id: 'b', label: '先做晚刊', impact: '晚间' }],
        actions: !sent && mode === 'feishu' && !oldTicket ? ['identify'] : ['choose'],
        latest_result: sent ? (mode === 'desktop' ? winner : '已选择方案') : null
      })
    }
    return Response.json({ item: { ...row('one'), revision: 7, progress_revision: 1 },
      automation: { pending_since: null, flows: [{
        ...flow('plan_review', 'waiting_user'), flow_revision: ref.flow_revision, step_id: ref.step_id,
        steps: [step('plan_review', 'completed')]
      }] } })
  })
  render(<PlatformWorkspaceHeader projectId={project} execution={execution} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  const click = (name: string) => act(async () => fireEvent.click(screen.getByRole('button', { name })))
  if (passive) {
    await click('在这台电脑确认身份')
    await click('已在飞书确认，核对身份')
    expect(screen.getByText('先做晚刊')).toBeTruthy()
    sent = true
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(writes).toHaveLength(0)
    expect(screen.queryByText('先做晚刊')).toBeNull()
    expect(screen.queryByText('下一步在哪里展示？')).toBeNull()
    if (finished) {
      expect(screen.getAllByText(winner)).toHaveLength(1)
      publicResult = mode === 'changed' ? '桌面已确认按此版实施' : ''
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(screen.queryByText(winner)).toBeNull()
      if (publicResult) expect(screen.getByText(publicResult)).toBeTruthy()
      else expect(screen.queryByRole('status', { name: '上次决定' })).toBeNull()
    } else if (mode === 'poll') {
      expect(reads).toEqual([null, 'ticket-one', 'ticket-one', null])
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(screen.getAllByText(winner)).toHaveLength(1)
      expect(screen.getByText('上一题 · 先做哪一版？')).toBeTruthy()
      expect(screen.getByRole('button', { name: '在这台电脑确认身份' })).toBeTruthy()
      expect(chooser.value).toBe('one')
    } else {
      expect(screen.queryByText(winner)).toBeNull()
      expect(screen.queryByRole('combobox', { name: '项目事项' })).toBeNull()
    }
    return
  }
  if (mode === 'feishu') {
    await click('在这台电脑确认身份')
    await click('已在飞书确认，核对身份')
    startDelayedPoll = true
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(staleRead).toBeDefined()
  }
  fireEvent.click(screen.getByText('先做晚刊'))
  await click('确认并重新规划')
  if (staleRead) await act(async () => staleRead!(new Response(null, { status: 403 })))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ ref: first, option_id: 'b' })
  expect(screen.getByRole('status', { name: '上次决定' }).textContent).toContain('上一题 · 先做哪一版？')
  expect(screen.getAllByText(winner)).toHaveLength(1)
  expect(screen.getByRole('heading', { name: '下一步在哪里展示？' })).toBeTruthy()
  expect(screen.getByLabelText('当前决定').textContent).not.toContain(winner)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认并重新规划' }).disabled).toBe(true)
  await act(async () => fireEvent.change(chooser, { target: { value: '' } }))
  expect(screen.queryByText(winner)).toBeNull()
})

it('reads a permitted result from a normal poll and removes it when accounts change', async () => {
  const summary = '桌面已选择「先做晨报」'
  fetch.mockImplementation(async input => {
    const url = String(input)
    if (url.startsWith('/api/workspace/items?')) return page()
    if (url.endsWith('/candidates')) return Response.json({ task_id: 'one', comparison: null })
    if (url.endsWith('/automation-decision')) return Response.json({
      ref: null, kind: 'none', question: '', options: [], actions: [], latest_result: summary
    })
    return result('one', flow('plan'))
  })
  render(<PlatformWorkspaceHeader projectId={project} execution={execution} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  expect(screen.getAllByText(summary)).toHaveLength(1)
  await act(async () => window.dispatchEvent(new Event('ce-account-changed')))
  expect(screen.queryByText(summary)).toBeNull()
})

it('opens evidence for its delivery and keeps the old record out of a missing or failed verification', async () => {
  vi.useFakeTimers()
  const first = 'delivery-one'
  const second = 'delivery-two'
  const submitted = (delivery_id: string) => ({ ...step('verify', 'completed', 0), delivery_id })
  let steps: object[] = [submitted(first)]
  let currentId = first
  let readRecord: ((response: Response) => void) | undefined
  const path = '/api/workspace/agent-tasks/one/deliveries/'
  fetch.mockImplementation(async (input, init) => {
    expect(init?.method).toBeUndefined()
    const url = String(input)
    if (url.startsWith('/api/workspace/items?')) return page()
    if (url === '/api/workspace/agent-tasks/one') return Response.json({
      item: { ...row('one'), current_delivery_id: currentId },
      automation: { pending_since: null, flows: [{ ...flow('acceptance'), steps }] }
    })
    if (url === path + first + '/evidence/0') return new Promise((resolve) => { readRecord = resolve })
    const present = url === path + first + '/evidence'
    if (!present) expect(url).toBe(path + second + '/evidence')
    return Response.json({ delivery_id: present ? first : second, checks: [{
      requirement: '项目目录', actual: present ? '运行在 B 项目目录' : '本版缺少进程记录',
      status: present ? 'passed' : 'unverified', kind: present ? 'record' : null
    }] })
  })
  render(<PlatformWorkspaceHeader projectId={project} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  expect(screen.getByRole('heading', { name: '本次交付 · 第 1 版' })).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '查看记录 · 项目目录' })))
  expect(screen.getByRole('dialog', { name: '项目目录' })).toBeTruthy()
  currentId = second
  steps = [submitted(first), submitted(second)]
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  await act(async () => readRecord!(new Response('old process data', { headers: { 'Content-Type': 'text/plain' } })))
  expect(screen.queryByText('old process data')).toBeNull()
  expect(screen.getByRole('heading', { name: '本次交付 · 第 2 版' })).toBeTruthy()
  expect(screen.getByText('本版缺少进程记录')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '查看记录 · 项目目录' })).toBeNull()
  steps.push(step('verify', 'failed', 1))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByText('本轮验证失败，未生成本次交付证据。')).toBeTruthy()
  expect(screen.queryByText('运行在 B 项目目录')).toBeNull()
  await act(async () => fireEvent.change(screen.getByRole('combobox', { name: '交付版本' }), { target: { value: first } }))
  expect(screen.getByRole('heading', { name: '历史交付 · 第 1 版' })).toBeTruthy()
  expect(screen.getByText('运行在 B 项目目录')).toBeTruthy()
})

it('keeps a record already being read open as history when a newer delivery arrives', async () => {
  vi.useFakeTimers()
  const ids = ['first']
  fetch.mockImplementation(async (input) => {
    const url = String(input)
    if (url.startsWith('/api/workspace/items?')) return page()
    if (url.endsWith('/evidence/0')) return new Response('已显示的记录', { headers: { 'Content-Type': 'text/plain' } })
    if (url.endsWith('/evidence')) return Response.json({ delivery_id: 'first', checks: [
      { requirement: '核对目录', actual: '已核对', status: 'passed', kind: 'record' }
    ] })
    const steps = ids.map((delivery_id) => ({ ...step('verify', 'completed', 0), delivery_id }))
    return Response.json({ item: { ...row('one'), current_delivery_id: ids.at(-1) },
      automation: { pending_since: null, flows: [{ ...flow('acceptance'), steps }] } })
  })
  render(<PlatformWorkspaceHeader projectId={project} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '查看记录 · 核对目录' })))
  expect(screen.getByText('已显示的记录')).toBeTruthy()
  ids.push('second')
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByText('已显示的记录')).toBeTruthy()
  expect(screen.getByText('已有新版，正在查看历史交付。')).toBeTruthy()
})

it('queues the selected local task and worktree only after an explicit click and retries the same request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const hostId = `runtime:${environmentId}`
  mockStore.repos = [{ id: 'repo', executionHostId: hostId, path: 'E:/example/fixture/project' }]
  mockStore.worktreesByRepo = { repo: [
    { id: 'local-tree', path: 'E:/example/fixture/worktree', displayName: '本机检出', hostId },
    { id: 'other-tree', path: '/fixtures/remote', displayName: '远端检出', hostId: 'ssh:other', runtimeOwnerEnvironmentId: environmentId }
  ] }
  const submissions: string[] = []
  fetch.mockImplementation(async (path, options) => {
    const url = String(path)
    if (url.startsWith('/api/workspace/items?')) return page()
    if (url === '/api/workspace/agent-tasks/one') {
      return submissions.length === 2 ? result('one', flow('plan')) :
        Response.json({ item: row('one'), automation: { pending_since: null, flows: [] } })
    }
    if (url === '/api/workspace/tasks/one/brief') return Response.json({
      item: { ...row('one'), origin: 'task', revision: 7 },
      brief: { revision: 3, request_text: '核对发布', execution_directory_id: 'dir' },
      directories: [{ binding_id: 'dir', path: 'E:/example/fixture/project' }]
    })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture-csrf' })
    expect(url).toBe('/api/workspace/tasks/one/automation-enable')
    expect(options?.headers).toMatchObject({ 'X-Session-CSRF': 'fixture-csrf' })
    submissions.push(String(options?.body))
    if (submissions.length === 1) throw new Error('connection interrupted')
    return Response.json({ task_id: 'one', project_id: project, source_event_id: JSON.parse(submissions[0]).client_token }, { status: 202 })
  })
  render(<PlatformWorkspaceHeader projectId={project} execution={execution} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  await act(async () => { await vi.dynamicImportSettled() })
  expect(screen.queryByRole('option', { name: /远端检出/ })).toBeNull()
  const start = screen.getByRole<HTMLButtonElement>('button', { name: '启动 Codex' })
  expect(start.disabled).toBe(true)
  fireEvent.change(screen.getByRole('combobox', { name: '本机工作树' }), { target: { value: 'local-tree' } })
  expect(submissions).toHaveLength(0)
  await act(async () => fireEvent.click(start))
  expect(screen.getByText('启动结果尚未确认。重试会沿用同一请求。')).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '重试原启动请求' })))
  expect(submissions).toHaveLength(2)
  expect(submissions[0]).toBe(submissions[1])
  expect(JSON.parse(submissions[0])).toMatchObject({ expected_revision: 7, brief_revision: 3, agent: 'codex', worktree_id: 'local-tree' })
  expect(screen.getByText('已入队，等待调度。')).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByText('制定方案').closest('li')?.getAttribute('aria-current')).toBe('step')
  expect(screen.queryByText('已入队，等待调度。')).toBeNull()
})

it('leaves the remote drawer read-only even when a project runtime is present', async () => {
  vi.mocked(remoteContext).mockReturnValue({ context: 'fixture', scope: 'fixture' })
  fetch.mockResolvedValueOnce(page()).mockResolvedValueOnce(receipt('one'))
  render(<PlatformWorkspaceHeader projectId={project} execution={execution} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  expect(screen.getByText('制定方案')).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: '本机工作树' })).toBeNull()
  expect(screen.queryByRole('button', { name: '新建事项' })).toBeNull()
  expect(fetch.mock.calls.every(([, options]) => !options?.method)).toBe(true)
})

it('creates and selects a new project task, leaving automation to a separate launch action', async () => {
  const id = '00000000-0000-4000-8000-000000000021'
  const item = { id, project_id: project, title: '核对发布流程', origin: 'task', revision: 1 }
  const requirement = '运行发布检查并记录结果。'
  const brief = (revision: number, request_text: string) => ({ item, directories: [],
    brief: { revision, request_text, execution_directory_id: null } })
  const writes: unknown[] = []
  fetch.mockImplementation(async (path, options) => {
    const url = String(path)
    if (url.startsWith('/api/workspace/items?')) return Response.json({ items: [], total: 0, list_revision: 0 })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture-csrf' })
    if (options?.method === 'POST') {
      writes.push([url, JSON.parse(String(options.body))])
      return Response.json(url.endsWith('/brief') ? brief(1, requirement) : { item })
    }
    if (url === `/api/workspace/tasks/${id}/brief`) return Response.json(brief(0, ''))
    expect(url).toBe(`/api/workspace/agent-tasks/${id}`)
    return Response.json({ item, automation: { pending_since: null, flows: [] } })
  })
  render(<PlatformWorkspaceHeader projectId={project} execution={execution} />)
  const chooser = await openTasks()
  await act(async () => { await vi.dynamicImportSettled() })
  const create = screen.getByRole('button', { name: '新建事项' })
  await act(async () => fireEvent.click(create))
  fireEvent.change(screen.getByLabelText('事项标题'), { target: { value: item.title } })
  fireEvent.change(screen.getByLabelText('需求说明'), { target: { value: requirement } })
  await act(async () => fireEvent.submit(screen.getByRole('button', { name: '保存事项' }).closest('form')!))
  expect(chooser.value).toBe(id)
  expect(document.activeElement).toBe(chooser)
  expect(create.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('button', { name: '保存事项' })).toBeNull()
  expect(writes).toEqual([
    ['/api/workspace/items', { project_id: project, title: item.title }],
    [`/api/workspace/tasks/${id}/brief`, { expected_revision: 0, request_text: requirement,
      acceptance_text: '', constraints_text: '', references: [], execution_directory_id: null }]
  ])
})

it('polls authenticated task details and updates stages without replacing the selected control or expanded evidence', async () => {
  vi.useFakeTimers()
  fetch.mockResolvedValueOnce(page()).mockResolvedValueOnce(receipt('one')).mockResolvedValueOnce(receipt('one', 'plan_review', 0))
  render(<PlatformWorkspaceHeader projectId={project} projectName="项目" />)
  const chooser = await openTasks()
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/workspace/items?project_id=workbench&limit=100&offset=0')
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  expect(fetch.mock.calls[1]?.[0]).toBe('/api/workspace/agent-tasks/one')
  expect(fetch.mock.calls[1]?.[1]?.headers).toEqual({ 'X-Session-Client': 'panel' })
  const summary = screen.getByText('制定方案').closest('summary')!
  const details = summary.closest('details')!
  expect(details.closest('li')?.getAttribute('aria-current')).toBe('step')
  expect(screen.getByText('独立方案审查').closest('summary')).toBeNull()
  details.open = true
  summary.tabIndex = 0
  summary.focus()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByText('独立方案审查').closest('li')?.getAttribute('aria-current')).toBe('step')
  expect(screen.getByText(/退出码 0/)).toBeTruthy()
  expect(screen.getByText(/第 1 次/)).toBeTruthy()
  expect(details.open).toBe(true)
  expect(document.activeElement).toBe(summary)
  expect(screen.getByRole('combobox')).toBe(chooser)
  expect(chooser.value).toBe('one')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '关闭任务流水线' })))
  await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('discards superseded responses and aborts reads when the project changes', async () => {
  let completeOld: (value: Response) => void = () => {}
  let firstSignal: AbortSignal | null | undefined
  let nextSignal: AbortSignal | null | undefined
  fetch.mockResolvedValueOnce(page())
    .mockImplementationOnce(async (_path, options) => {
      firstSignal = options?.signal
      return new Promise((resolve) => { completeOld = resolve })
    })
    .mockImplementationOnce(async (_path, options) => {
      nextSignal = options?.signal
      return receipt('two', 'verify')
    })
  const view = render(<PlatformWorkspaceHeader projectId={project} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  await act(async () => fireEvent.change(chooser, { target: { value: 'two' } }))
  expect(firstSignal?.aborted).toBe(true)
  await act(async () => completeOld(receipt('one')))
  expect(chooser.value).toBe('two')
  expect(screen.getByText('测试').closest('li')?.getAttribute('aria-current')).toBe('step')
  view.rerender(<PlatformWorkspaceHeader projectId="another" />)
  expect(nextSignal?.aborted).toBe(true)
  expect(screen.queryByRole('combobox')).toBeNull()
})

it.each([
  ['decision_authority_changed', '原授权已变更。请先核对已有改动，确认指定人后再从飞书重新交办。'],
  ['decision_dispatch_unconfirmed', '原操作是否已执行还未核实。请先检查原会话，暂勿重复交办。']
])('shows recovery guidance for %s before opening the workflow history', async (reason, message) => {
  fetch.mockResolvedValueOnce(page())
    .mockResolvedValueOnce(result('one', flow('implementation', 'waiting_external', reason)))
  render(<PlatformWorkspaceHeader projectId={project} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  const status = screen.getByRole('status')
  expect(status.textContent).toBe(message)
  expect(status.closest('details')).toBeNull()
  expect(screen.getByText('流程记录').closest('details')?.open).toBe(false)
})

it('shows configuration waits, review verdicts, and only confirmed develop retests', async () => {
  vi.useFakeTimers()
  fetch.mockResolvedValueOnce(page())
    .mockResolvedValueOnce(result('one', { ...flow('implementation', 'waiting_external', 'verification_not_configured'),
      steps: [{ ...step('plan_review', 'completed'), review_verdict: 'revise' }, step('code_review', 'completed')]
    }))
    .mockResolvedValueOnce(result('one', flow('acceptance', 'completed', 'acceptance_approved')))
    .mockResolvedValueOnce(result('one', flow('acceptance', 'awaiting_acceptance')))
    .mockResolvedValueOnce(result('one', flow('integration', 'waiting_external', 'integration_not_connected')))
    .mockResolvedValueOnce(result('one', {
      ...flow('integration', 'waiting_external', 'integration_not_connected'), integration_approved: 1
    }))
    .mockResolvedValueOnce(result('one', flow('integration', 'running', 'integration_not_connected')))
    .mockResolvedValueOnce(result('one', { ...flow('integration', 'waiting_external', 'integration_incomplete'),
      steps: [step('integrate', 'unknown')]
    }))
    .mockResolvedValueOnce(result('one', flow('integration', 'completed')))
    .mockResolvedValueOnce(result('one', { ...flow('integration', 'completed'),
      steps: [{ ...step('integrate', 'completed'), target_sha: 'abcdef', target_test_passed: 1 }]
    }))
    .mockResolvedValueOnce(result('one', { ...flow('integration', 'completed', 'integration_not_connected'),
      steps: [{ ...step('integrate', 'completed'), target_sha: 'abcdef', candidate_test_passed: 1, target_test_passed: 1 }]
    }))
  render(<PlatformWorkspaceHeader projectId={project} />)
  const chooser = await openTasks()
  await act(async () => fireEvent.change(chooser, { target: { value: 'one' } }))
  const stage = (name: string) => screen.getByText(name).closest('li')
  expect(stage('候选与目标复测')?.nextElementSibling).toBe(stage('集成 develop'))
  expect(stage('测试')?.getAttribute('aria-current')).toBe('step')
  expect(stage('测试')?.textContent).toContain('等待配置验证命令')
  expect(stage('独立方案审查')?.textContent).toContain('要求修改')
  expect(stage('独立代码审查')?.textContent).toContain('审查已返回，结论待核实')
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  await tick()
  expect(screen.getByRole('status').textContent).toBe('已完成')
  expect(stage('集成 develop')?.textContent).toContain('未开始')
  await tick()
  expect(screen.getByRole('status').textContent).toBe('等待指定人验收')
  await tick()
  expect(screen.getByRole('status').textContent).toBe('等待登记 develop 集成目标')
  await tick()
  expect(screen.getByRole('status').textContent).toBe('已批准，复测通过后集成')
  await tick()
  expect(stage('集成 develop')?.getAttribute('aria-current')).toBe('step')
  expect(screen.getByRole('status').textContent).toBe('复测与集成中')
  expect(stage('候选与目标复测')?.textContent).toContain('等待复测回执')
  await tick()
  expect(stage('候选与目标复测')?.textContent).toContain('结果待核实')
  await tick()
  expect(screen.getByRole('status').textContent).toBe('结果待核实')
  expect(stage('候选与目标复测')?.textContent).toContain('结果待核实')
  await tick()
  expect(stage('候选与目标复测')?.textContent).toContain('候选副本复测结果待核实')
  expect(stage('候选与目标复测')?.textContent).toContain('develop 目标副本复测已通过')
  await tick()
  expect(screen.getByRole('status').textContent).toBe('已集成 · 提交 abcdef')
  expect(stage('候选与目标复测')?.textContent).toContain('候选副本复测已通过')
  expect(stage('候选与目标复测')?.textContent).toContain('develop 目标副本复测已通过')
})
