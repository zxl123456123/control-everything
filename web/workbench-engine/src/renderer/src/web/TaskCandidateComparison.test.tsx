// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import TaskCandidateComparison from './TaskCandidateComparison'
import { FeedbackDrafts } from './CandidateFeedback'
import { contextFetch } from './remote-context'

vi.mock('./remote-context', () => ({ contextFetch: vi.fn(), remoteContext: () => null }))
const fetch = vi.mocked(contextFetch)
const taskId = 'task-1'
const projectId = 'project-1'
const path = '/api/workspace/tasks/' + taskId + '/candidates'
type Slot = 'A' | 'B'
function candidate(slot: Slot) {
  return {
    slot, agent: 'codex', direction: slot === 'A' ? '列表布局' : '卡片布局', state: 'pending',
    detail: '', session_id: null as string | null, worktree_id: null as string | null, can_send: false
  }
}
function comparison() {
  return { baseline: 'c'.repeat(40), selected: null as Slot | null, version: 1, candidates: [candidate('A'), candidate('B')],
    feedback: [] as Array<{ slot: Slot; text: string; request_id: string; state: string }> }
}
const reply = (value: ReturnType<typeof comparison> | null) => Response.json({ task_id: taskId, comparison: value })
const click = (text: string) => act(async () => fireEvent.click(screen.getByRole('button', { name: text })))
const renderTask = () => render(<TaskCandidateComparison taskId={taskId} projectId={projectId} />)

afterEach(() => { cleanup(); fetch.mockReset(); vi.useRealTimers() })

it('starts from one registration, keeps B operable when A fails, and restores the chosen feedback target', async () => {
  const data = comparison()
  let registered = false
  let failA!: () => void
  const submissions: Array<{ slot: Slot; text: string; expected_version: number; client_token: string }> = []
  const posts: string[] = []
  fetch.mockImplementation(async (input, options) => {
    const url = String(input)
    if (url.endsWith('/preview-status')) return Response.json({ ready: true })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (url.endsWith('/brief')) return Response.json({ item: { id: taskId, project_id: projectId, origin: 'task', revision: 3 }, brief: { revision: 1 } })
    if (options?.method !== 'POST') { expect(url).toBe(path); return reply(registered ? data : null) }
    posts.push(url)
    const body = JSON.parse(String(options.body))
    expect(options.headers).toMatchObject({ 'X-Session-CSRF': 'fixture' })
    if (url === path) {
      expect(body).toMatchObject({ expected_revision: 3, brief_revision: 1, A: { direction: '列表布局' }, B: { direction: '卡片布局' } })
      registered = true
    } else if (url.endsWith('/A/start')) {
      await new Promise<void>((resolve) => { failA = resolve })
      data.candidates[0].state = 'failed'
      data.candidates[0].worktree_id = 'tree-a'
      data.candidates[0].detail = 'agent_disabled'
    } else if (url.endsWith('/B/start')) {
      Object.assign(data.candidates[1], { state: 'running', worktree_id: 'tree-b', session_id: 'session-b', can_send: true })
    } else if (url.endsWith('/selection')) {
      expect(body).toEqual({ slot: 'B', expected_version: 1 })
      data.selected = 'B'
      data.version++
    } else if (url.endsWith('/feedback/status')) {
      expect(body).toEqual(submissions[0])
      return Response.json({ slot: 'B', request_id: submissions.length === 1 ? null : 'request-b',
        state: submissions.length === 1 ? 'not_observed' : 'input_accepted' })
    } else if (url.endsWith('/feedback')) {
      submissions.push(body)
      if (submissions.length === 1) throw new Error('connection interrupted')
      expect(body).toMatchObject({ slot: 'B', text: '保留卡片日期', expected_version: 2 })
      data.feedback.push({ slot: body.slot, text: body.text, request_id: 'request-b', state: 'input_accepted' })
    } else throw new Error('unexpected request ' + url)
    return reply(data)
  })
  const view = renderTask()
  await screen.findByRole('button', { name: '试两个方案' })
  expect(posts).toEqual([])
  await click('试两个方案')
  fireEvent.change(screen.getByRole('textbox', { name: '方案 A 的尝试方向' }), { target: { value: '列表布局' } })
  fireEvent.change(screen.getByRole('textbox', { name: '方案 B 的尝试方向' }), { target: { value: '卡片布局' } })
  await click('启动 A 和 B')
  expect(posts).toEqual([path, path + '/A/start', path + '/B/start'])
  expect(screen.getByRole('link', { name: '打开 B 预览' }).getAttribute('href')).toBe('/candidate-preview/task-1/B')
  await click('选择方案 B')
  await act(async () => failA())
  await click('重新对比')
  expect(within(screen.getByRole('article', { name: '方案 A' })).getByText('Agent 已禁用')).toBeTruthy()
  expect(screen.queryByRole('link', { name: '打开 A 预览' })).toBeNull()
  expect(screen.getByRole('link', { name: '打开 B 预览' })).toBeTruthy()
  view.unmount()
  renderTask()
  await screen.findByRole('button', { name: '提意见' })
  expect(screen.queryByRole('textbox')).toBeNull()
  await click('提意见')
  await click('其他想法')
  const draft = await screen.findByRole('textbox', { name: '给方案 B 提修改意见' })
  expect(screen.queryByRole('textbox', { name: '给方案 A 提修改意见' })).toBeNull()
  fireEvent.change(draft, { target: { value: '保留卡片日期' } })
  await click('发送给方案 B')
  await click('重试原发送')
  expect(submissions).toHaveLength(2)
  expect(submissions[1]).toEqual(submissions[0])
  expect(screen.getByText('方案 B · 会话已接收')).toBeTruthy()
})

it('discards an earlier poll that returns after a confirmed preference change', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const data = comparison()
  Object.assign(data.candidates[1], { state: 'running', worktree_id: 'tree-b', detail: 'idle', can_send: true })
  let read = 0
  let finishOld!: (response: Response) => void
  fetch.mockImplementation(async (input, options) => {
    if (String(input).endsWith('/preview-status')) return Response.json({ ready: true })
    if (String(input) === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (options?.method === 'POST') { data.selected = 'B'; data.version++; return reply(data) }
    if (++read === 2) return new Promise((resolve) => { finishOld = resolve })
    return reply(data)
  })
  await act(async () => { renderTask() })
  const stale = reply(data)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  await click('选择方案 B')
  await act(async () => finishOld(stale))
  expect(screen.getByRole('button', { name: '已选方案 B' }).getAttribute('aria-pressed')).toBe('true')
})

it('shows only verified previews and folds an unavailable composer without losing the preference', async () => {
  const data = comparison()
  data.selected = 'B'
  for (const row of data.candidates) Object.assign(row, { state: 'running', worktree_id: 'tree-' + row.slot, detail: 'working' })
  fetch.mockImplementation(async input => {
    if (String(input).endsWith('/preview-status')) {
      const ready = String(input).endsWith('/A/preview-status')
      return Response.json({ ready, externalOnly: !ready })
    }
    return reply(data)
  })
  renderTask()
  await screen.findByRole('button', { name: '重新对比' })
  await click('重新对比')
  expect(await screen.findByRole('link', { name: '打开 A 预览' })).toBeTruthy()
  expect(screen.queryByRole('link', { name: '打开 B 预览' })).toBeNull()
  expect(screen.getByRole('link', { name: '查看 B 外部打开入口' }).getAttribute('href')).toBe('/candidate-preview/' + taskId + '/B')
  expect(screen.queryByRole('textbox', { name: '给方案 B 提修改意见' })).toBeNull()
  await click('提意见')
  await click('其他想法')
  expect(screen.getByText('执行中。会话可接收时再手动发送。')).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '发送给方案 B' }).disabled).toBe(true)
})

function chosen() {
  const data = comparison()
  data.selected = 'B'
  for (const row of data.candidates) Object.assign(row, {
    state: 'running', worktree_id: 'tree-' + row.slot, session_id: 'chat-' + row.slot, detail: 'idle', can_send: true
  })
  data.feedback.push({ slot: 'B', text: '旧意见', request_id: 'previous', state: 'input_accepted' })
  return data
}

it('combines only the selected draft, does not send on preference changes, and preserves newer edits', async () => {
  const data = chosen()
  let finish!: (r: Response) => void
  const submissions: object[] = []
  fetch.mockImplementation(async (input, options) => {
    const url = String(input)
    if (url.endsWith('/preview-status')) return Response.json({ ready: false })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (options?.method === 'POST') {
      const body = JSON.parse(String(options.body))
      if (url.endsWith('/selection')) { data.selected = body.slot; data.version++ }
      if (url.endsWith('/feedback')) submissions.push(body)
      if (url.endsWith('/feedback/status')) return new Promise(resolve => { finish = resolve })
    }
    return reply(data)
  })
  renderTask()
  expect(await screen.findByText('已选 B · 卡片布局')).toBeTruthy()
  expect(screen.getByText('B 已收到上条意见，修改结果待确认。')).toBeTruthy()
  expect(screen.getByText('旧意见').closest('details')?.open).toBe(false)
  await click('提意见')
  fireEvent.click(screen.getByLabelText('列出还没验证的地方'))
  fireEvent.click(screen.getByLabelText('总结这版改动'))
  await click('补充一句')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留日期\n中文输入' } })
  await click('重新对比')
  await click('选择方案 A')
  await click('提意见')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '总结这版改动' }).checked).toBe(false)
  await click('重新对比')
  await click('选择方案 B')
  await click('继续编辑意见')
  expect(submissions).toHaveLength(0)
  await click('发送给方案 B')
  expect(submissions).toEqual([{ slot: 'B', expected_version: 3, client_token: expect.any(String),
    text: '总结这版改动\n列出还没验证的地方\n保留日期\n中文输入' }])
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '后写的草稿' } })
  await act(async () => finish(Response.json({ slot: 'B', request_id: 'this-request', state: 'input_accepted' })))
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('后写的草稿')
  expect(submissions).toHaveLength(1)
})

it('never sends under a replacement account when bootstrap finishes late', async () => {
  const drafts = new FeedbackDrafts()
  const data = chosen()
  let finish!: (response: Response) => void
  fetch.mockImplementation(async (input) => {
    const url = String(input)
    if (url.endsWith('/preview-status')) return Response.json({ ready: false })
    if (url === '/api/bootstrap') return new Promise((resolve) => { finish = resolve })
    return reply(data)
  })
  render(<TaskCandidateComparison taskId={taskId} projectId={projectId} feedbackDrafts={drafts} />)
  await screen.findByText('已选 B · 卡片布局')
  await click('提意见')
  fireEvent.click(screen.getByLabelText('总结这版改动'))
  await click('发送给方案 B')
  await act(async () => drafts.clear())
  await act(async () => finish(Response.json({ csrf_token: 'replacement' })))
  expect(fetch.mock.calls.some(([,init]) => init?.method === 'POST')).toBe(false)
})

it.each([true, false])('unlocks a stale B retry only after a conflict and confirmation, delayed check: %s', async (delay) => {
  const data = chosen()
  const submissions: Record<string, unknown>[] = []
  const checks: Record<string, unknown>[] = []
  fetch.mockImplementation(async (input, options) => {
    const url = String(input)
    if (url.endsWith('/preview-status')) return Response.json({ ready: false })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (options?.method !== 'POST') return reply(data)
    const body = JSON.parse(String(options.body))
    if (url.endsWith('/selection')) {
      data.selected = body.slot
      data.version++
      return reply(data)
    }
    if (url.endsWith('/feedback/status')) {
      checks.push(body)
      if (delay && checks.length === 2) throw new Error('lost status')
      return Response.json({ request_id: null, slot: 'B', state: 'not_observed' })
    }
    submissions.push(body)
    return new Response(null, { status: submissions.length === 1 ? 408 : 409 })
  })
  renderTask()
  await screen.findByText('已选 B · 卡片布局')
  await click('提意见')
  await click('其他想法')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '原意见' } })
  await click('发送给方案 B')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留我的新草稿' } })
  await click('重新对比')
  await click('选择方案 A')
  await click('重新对比')
  await click('选择方案 B')
  expect(submissions).toHaveLength(1)
  await click('重试原发送')
  if (delay) {
    expect(screen.queryByRole('button', { name: '重试原发送' })).toBeNull()
    await click('核对发送结果')
  }
  expect(submissions).toEqual([submissions[0], submissions[0]])
  expect(checks).toEqual(Array(delay ? 3 : 2).fill(submissions[0]))
  expect(submissions[0]).toMatchObject({ slot: 'B', expected_version: 1, text: '原意见' })
  expect(screen.getByText(/请核对当前草稿后另发/)).toBeTruthy()
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('保留我的新草稿')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '发送给方案 B' }).disabled).toBe(false)
})

it('keeps edits made while the original submission is being refused', async () => {
  const data = chosen()
  let finish!: (response: Response) => void
  fetch.mockImplementation(async (input) => {
    const url = String(input)
    if (url.endsWith('/preview-status')) return Response.json({ ready: false })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (url.endsWith('/feedback')) return new Promise((resolve) => { finish = resolve })
    return reply(data)
  })
  renderTask()
  await screen.findByText('已选 B · 卡片布局')
  await click('提意见')
  await click('其他想法')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '第一份意见' } })
  await click('发送给方案 B')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '补充说明' } })
  await act(async () => finish(new Response('', { status: 409 })))
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('补充说明')
  expect(screen.getByText(/发送未受理/)).toBeTruthy()
})

it('checks a lost response after reopening without sending again or borrowing a same-text receipt', async () => {
  const data = chosen()
  const drafts = new FeedbackDrafts()
  const checks: object[] = []
  const sends: object[] = []
  fetch.mockImplementation(async (input, options) => {
    const url = String(input)
    if (url.endsWith('/preview-status')) return Response.json({ ready: true })
    if (url === '/api/bootstrap') return Response.json({ csrf_token: 'fixture' })
    if (url.endsWith('/feedback')) { sends.push(JSON.parse(String(options?.body))); throw new Error('timeout') }
    if (url.endsWith('/feedback/status')) {
      checks.push(JSON.parse(String(options?.body)))
      return Response.json({ request_id: 'new', slot: 'B', state: checks.length === 1 ? 'unknown' : 'turn_started' })
    }
    return reply(data)
  })
  const mount = () => render(<TaskCandidateComparison taskId={taskId} projectId={projectId} feedbackDrafts={drafts} />)
  const view = mount()
  await screen.findByText('已选 B · 卡片布局')
  await click('提意见')
  await click('其他想法')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '旧意见' } })
  await click('发送给方案 B')
  view.unmount()
  mount()
  await screen.findByRole('button', { name: '核对发送结果' })
  expect(screen.queryByRole('button', { name: '重试原发送' })).toBeNull()
  await click('核对发送结果')
  expect(sends).toHaveLength(1)
  expect(checks).toEqual([sends[0], sends[0]])
  expect(screen.queryByRole('textbox')).toBeNull()
})
