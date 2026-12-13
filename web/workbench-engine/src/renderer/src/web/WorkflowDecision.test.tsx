// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { readDecision, matchesProgress, WorkflowDecision, type DecisionRequests } from './WorkflowDecision'
import { contextFetch, remoteContext } from './remote-context'

vi.mock('./remote-context', () => ({ contextFetch: vi.fn(), remoteContext: vi.fn(() => null) }))

const fetch = vi.mocked(contextFetch)
const ref = {
  project_id: 'project', task_id: 'task', flow_id: 'flow', step_id: 'review', kind: 'plan_choice',
  flow_revision: 3, requirement_revision: 1, brief_revision: 2, expected_revision: 7, progress_revision: 0,
  wait_ref: 'question-one', grant_ref: 'grant', delivery_id: null
}
const progress = {
  item: { project_id: 'project', id: 'task', revision: 7, progress_revision: 0 },
  automation: { pending_since: null, flows: [{
    id: 'flow', step_id: 'review', flow_revision: 3, requirement_revision: 1,
    status: 'waiting_user', steps: [{ kind: 'plan_review', status: 'completed', delivery_id: null }]
  }] }
}
const decisions = {
  ref, kind: 'plan_choice' as const, actions: ['choose', 'other'], question: '显示在哪里？',
  options: [{ id: 'a', label: '标题下方', impact: '无需点击' }, { id: 'b', label: '详情页', impact: '保留空间' }]
}
const replies = (respond: (url: string, body: Record<string, unknown>, headers?: HeadersInit) => Response) => {
  fetch.mockImplementation(async (url, init) => url === '/api/bootstrap'
    ? Response.json({ csrf_token: 'local' }) : respond(String(url), JSON.parse(String(init?.body)), init?.headers))
}
function fixture(value: NonNullable<Awaited<ReturnType<typeof readDecision>>> = decisions) {
  const onTicket = vi.fn()
  const onUnauthorized = vi.fn()
  const onRefresh = vi.fn()
  const requests: DecisionRequests = new Map()
  const view = render(<WorkflowDecision {...{ value, onTicket, onRefresh, requests, onUnauthorized }} />)
  return { onTicket, onRefresh, onUnauthorized, requests, view }
}
const click = (name: string) => act(async () => fireEvent.click(screen.getByRole('button', { name })))
afterEach(async () => {
  cleanup()
  await act(async () => {})
  fetch.mockReset()
  vi.mocked(remoteContext).mockReturnValue(null)
})

it('matches one public revision and rejects mismatched phases, the next question and legacy data', async () => {
  expect(matchesProgress(decisions, progress)).toBe(true)
  const current = progress.automation.flows[0]
  for (const patch of [{ step_id: 'second' }, { step_id: null }, { flow_revision: 4 }, { flow_revision: undefined },
    { status: 'completed' }, { steps: [{ ...current.steps[0], status: 'running' }] }]) {
    expect(matchesProgress(decisions, { ...progress, automation: { pending_since: null, flows: [{ ...current, ...patch }] } })).toBe(false)
  }
  expect(matchesProgress(decisions, { ...progress, item: { ...progress.item, revision: 6 } })).toBe(false)
  fetch.mockResolvedValueOnce(Response.json({ ...decisions, ref: { ...ref, step_id: undefined } }))
  expect(await readDecision('task', new AbortController().signal)).toBeUndefined()
  vi.mocked(remoteContext).mockReturnValue({ context: 'test', scope: 'remote' })
  expect(await readDecision('task', new AbortController().signal)).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('requires explicit confirmation and reconciles the original token on a lost response', async () => {
  const seen: Record<string, unknown>[] = []
  replies((url, body) => {
    seen.push(body)
    if (!url.endsWith('/status')) throw new Error('response lost')
    return Response.json({ ref, disposition: 'applied', result_ref: 'saved' })
  })
  const { onRefresh } = fixture()
  fireEvent.click(screen.getByText('标题下方'))
  expect(seen).toEqual([])
  await click('确认并重新规划')
  expect(seen).toEqual([{ action: 'choose', ref, option_id: 'a', confirmed: true, client_token: expect.any(String) },
    { ref, client_token: seen[0].client_token }])
  expect(onRefresh).toHaveBeenCalledOnce()
})

it.each(['task_id', 'grant_ref', 'wait_ref'])('does not expose a conflicting answer for an unrelated %s', async (field) => {
  replies(() => Response.json({ ref: { ...ref, [field]: 'unrelated' }, disposition: 'handled',
    latest_result: '飞书已选择「其他项目」' }, { status: 409 }))
  const { onRefresh } = fixture()
  fireEvent.click(screen.getByText('标题下方'))
  await click('确认并重新规划')
  expect(onRefresh).toHaveBeenCalledWith()
  expect(screen.queryByText(/其他项目/)).toBeNull()
})

it('retries a missing decision only on request with the exact original command after reopening', async () => {
  const commands: Record<string, unknown>[] = []
  const checks: Record<string, unknown>[] = []
  replies((url, body) => {
    if (url.endsWith('/status')) {
      checks.push(body)
      if (checks.length === 1) throw new Error('offline')
      return Response.json({ ref, disposition: 'unknown' })
    }
    commands.push(body)
    if (commands.length === 1) throw new Error('response lost')
    return Response.json({ ref, disposition: 'replayed' })
  })
  const { requests, view, onRefresh, onTicket, onUnauthorized } = fixture()
  fireEvent.click(screen.getByText('其他想法'))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留日期\n重新分组' } })
  await click('提交新要求，重新拟定')
  expect(screen.queryByRole('button', { name: '重试原决定' })).toBeNull()
  await click('核对决定结果')
  expect(checks).toEqual(Array(2).fill({ ref, client_token: commands[0].client_token }))
  view.unmount()
  render(<WorkflowDecision {...{ value: decisions, requests, onRefresh, onTicket, onUnauthorized }} />)
  expect(commands).toHaveLength(1)
  expect(commands[0]).toEqual({ ref, action: 'other', text: '保留日期\n重新分组',
    confirmed: true, client_token: expect.any(String) })
  await click('重试原决定')
  expect(commands).toEqual([commands[0], commands[0]])
  expect(requests.size).toBe(0)
  expect(onRefresh).toHaveBeenCalledOnce()
})

it.each([401, 403, 409])('discards a frozen decision after retry returns %i', async (status) => {
  let attempts = 0
  replies((url) => {
    if (url.endsWith('/status')) return Response.json({ ref, disposition: 'unknown' })
    return new Response(null, { status: ++attempts === 1 ? 408 : status })
  })
  const { requests, onRefresh, onUnauthorized } = fixture()
  fireEvent.click(screen.getByText('标题下方'))
  await click('确认并重新规划')
  expect(attempts).toBe(1)
  await click('重试原决定')
  expect(requests.size).toBe(0)
  expect(attempts).toBe(2)
  expect(status === 409 ? onRefresh : onUnauthorized).toHaveBeenCalledOnce()
})

it('sends other as a new requirement, never as an implementation release', async () => {
  const seen: object[] = []
  const changed = { ...ref, kind: 'implement_choice' as const }
  replies((_, body) => { seen.push(body); return Response.json({ ref: changed, disposition: 'applied' }) })
  fixture({ ...decisions, kind: changed.kind, ref: changed })
  fireEvent.click(screen.getByText('其他想法'))
  const field = screen.getByRole('textbox')
  fireEvent.change(field, { target: { value: '改成日期分组' } })
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
  expect(seen).toEqual([])
  await click('提交新要求，重新拟定')
  expect(seen).toEqual([{ ref: changed, action: 'other', text: '改成日期分组', confirmed: true, client_token: expect.any(String) }])
})

it('separates recording from authorizing a push and refuses an expired session', async () => {
  const seen: object[] = []
  const current = { ...ref, kind: 'acceptance' as const, delivery_id: 'delivery' }
  replies((url, body) => {
    seen.push(body)
    if (url.endsWith('/offer')) return Response.json({
      repository: 'team/repo', branch: 'develop', expected_base: 'abc123', effect: 'push_after_retest',
      delivery_version: 2, offer_id: 'offer'
    })
    return new Response('', { status: 403 })
  })
  const { onUnauthorized } = fixture({ ...decisions, ref: current, kind: current.kind, actions: ['record', 'integrate'] })
  fireEvent.click(screen.getByText('通过并授权推送'))
  expect(seen).toEqual([])
  await click('核对推送目标')
  expect(screen.getByText('team/repo')).toBeTruthy()
  expect(screen.getByText('develop')).toBeTruthy()
  await click('通过验收并授权复测后推送')
  expect(seen).toEqual([{ ref: current }, { action: 'integrate', confirmed: true, ref: current,
    client_token: expect.any(String), offer_id: 'offer' }])
  expect(onUnauthorized).toHaveBeenCalledOnce()
})

it('sends a commitment only, claims a ticket once, and closes the proof when the sheet goes away', async () => {
  const seen: Record<string, unknown>[] = []
  replies((_, body, headers) => {
    seen.push(body)
    if (body.action === 'begin') return Response.json({ challenge_id: 'check', code: '9234', expires_at: '2099-10-01T09:40:42Z' })
    if (body.action === 'redeem') return Response.json({ ticket: 'session' })
    expect(headers).toMatchObject({ 'X-CE-Decision-Session': 'session' })
    return Response.json({})
  })
  const { onTicket, view } = fixture({ ...decisions, actions: ['identify'] })
  await click('在这台电脑确认身份')
  expect(seen[0]).toEqual({ action: 'begin', ref, window_proof_hash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  await click('已在飞书确认，核对身份')
  expect(seen[1].window_proof).not.toBe(seen[0].window_proof_hash)
  expect(onTicket).toHaveBeenCalledWith('session')
  await act(async () => view.unmount())
  expect(seen[2]).toEqual({ action: 'close', challenge_id: 'check' })
  expect(onTicket).toHaveBeenLastCalledWith(undefined)
})
