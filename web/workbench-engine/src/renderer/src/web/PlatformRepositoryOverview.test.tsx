// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import PlatformRepositoryOverview from './PlatformRepositoryOverview'
import type { PlatformProjectBootstrap } from './platform-project-bootstrap'

const environmentId = '00000000-0000-4000-8000-000000000009'
const hostId = 'runtime:' + environmentId
const mocks = vi.hoisted(() => ({
  state: {
    repos: [] as object[], worktreesByRepo: {} as Record<string, object[]>,
    fetchWorktrees: vi.fn(), setRightSidebarTab: vi.fn(), setRightSidebarOpen: vi.fn()
  },
  git: vi.fn(), rpc: vi.fn(), otherForge: vi.fn(), activate: vi.fn()
}))
vi.mock('@/store', () => ({
  useAppStore: Object.assign((selector: (state: typeof mocks.state) => unknown) => selector(mocks.state),
    { getState: () => mocks.state })
}))
vi.mock('@/runtime/runtime-git-status-client', () => ({ getRuntimeGitStatus: mocks.git }))
vi.mock('@/runtime/runtime-rpc-client', () => ({ callRuntimeRpc: mocks.rpc }))
vi.mock('@/lib/hosted-review-repo-read', () => ({ readHostedReviewForRepo: mocks.otherForge }))
vi.mock('@/lib/worktree-activation', () => ({ activateAndRevealWorktree: mocks.activate }))

const data: PlatformProjectBootstrap = {
  project: { id: 'board', name: '双仓' },
  runtime: { environmentId, offer: { v: 2, scope: 'runtime', endpoint: 'ws://127.0.0.1:23456',
    deviceToken: 'test-token', publicKeyB64: 'test-key' } },
  target: { repoId: 'A', repositories: [
    { bindingId: 'main', name: '前端', repoId: 'A' },
    { bindingId: 'service', name: '服务端', repoId: 'B' }
  ] },
  returnUrl: '/studio#project/board'
}
const tree = (id: string, repoId: string, host = hostId) => ({
  id, repoId, instanceId: id + '-instance', path: '/repos/' + repoId,
  hostId: host, isMainWorktree: true, branch: 'refs/heads/main', head: repoId + '-head'
})
const prRepo = { owner: 'main-org', repo: 'server' }
const review = {
  number: 12, title: '服务端接口', url: 'https://github.com/main-org/server/pull/12',
  headSha: 'pr-commit', headRefName: 'main', prRepo, state: 'open', checksStatus: 'failure'
}
const failed = {
  name: 'server-build', url: 'https://github.com/main-org/server/actions/runs/88',
  status: 'completed', conclusion: 'failure'
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.state.repos = ['A', 'B'].map(id => ({ id, path: '/repos/' + id, executionHostId: hostId }))
  mocks.state.worktreesByRepo = {
    A: [tree('tA', 'A'), tree('wrong-host', 'A', 'runtime:elsewhere')], B: [tree('tB', 'B')]
  }
  mocks.state.fetchWorktrees.mockResolvedValue(true)
  mocks.activate.mockReturnValue({ primaryTabId: null })
  mocks.git.mockImplementation(async ({ worktreeId }) => ({
    upstreamStatus: { hasUpstream: false, ahead: 0, behind: 0 },
    entries: worktreeId === 'tA' ? [{ path: 'front.ts', area: 'staged' }, { path: 'front.ts', area: 'unstaged' }] : []
  }))
  mocks.rpc.mockImplementation(async (_target, method, args) => {
    if (method === 'github.repoSlug') return args.repo === 'id:B' ? prRepo : null
    if (args.repo !== 'id:B') throw new Error('incorrect repo')
    if (method === 'github.prForBranch') return { kind: 'found', pr: review }
    if (method === 'github.prChecks') return [failed]
    throw new Error('unexpected method')
  })
  mocks.otherForge.mockResolvedValue(null)
})
afterEach(cleanup)

function row(name: string) {
  const element = screen.getByRole('heading', { name }).closest('article')
  if (!element) throw new Error('Missing repository group')
  return within(element)
}

it('keeps files, PRs, check links and workspace navigation scoped across identically named branches', async () => {
  render(<PlatformRepositoryOverview data={data} />)
  expect(await row('前端').findByText('1 个文件有改动')).toBeTruthy()
  const ci = await row('服务端').findByRole('link', { name: 'server-build' })
  expect(ci.getAttribute('href')).toBe(failed.url)
  expect(row('服务端').getByRole('link', { name: /PR #12/ }).getAttribute('href')).toBe(review.url)
  expect(row('前端').queryByRole('link')).toBeNull()
  expect(screen.getAllByText('main')).toHaveLength(2)
  expect(mocks.rpc).toHaveBeenCalledWith({ kind: 'environment', environmentId }, 'github.prChecks', {
    repo: 'id:B', prNumber: 12, prRepo, headSha: 'pr-commit', noCache: false
  }, expect.anything())
  expect(mocks.rpc).toHaveBeenCalledWith(expect.anything(), 'github.prForBranch',
    expect.objectContaining({ repo: 'id:B', branch: 'main', currentHeadOid: 'B-head' }), expect.anything())
  fireEvent.click(row('前端').getByRole('button', { name: '查看改动' }))
  fireEvent.click(row('服务端').getByRole('button', { name: '查看改动' }))
  expect(mocks.activate.mock.calls.map(call => call[0])).toEqual(['tA', 'tB'])
  expect(mocks.activate).toHaveBeenCalledWith('tB', { executionHostId: hostId, providesInitialSurface: true })
})

it('drops old review links when a connected provider becomes unavailable and keeps local changes', async () => {
  render(<PlatformRepositoryOverview data={data} />)
  await row('服务端').findByRole('link', { name: 'server-build' })
  mocks.rpc.mockImplementation(async (_target, method) =>
    method === 'github.repoSlug' ? prRepo : { kind: 'upstream-error' })
  fireEvent.click(screen.getByRole('button', { name: '刷新仓库状态' }))
  await row('服务端').findByText('远端状态未知')
  expect(row('服务端').queryByRole('link')).toBeNull()
  expect(await row('前端').findByText('1 个文件有改动')).toBeTruthy()
})

it('publishes local changes before a slow provider and ignores its superseded result', async () => {
  const pending = Promise.withResolvers<unknown>()
  onTestFinished(() => pending.resolve(null))
  mocks.rpc.mockImplementation(async (_target, method, args) => {
    if (method === 'github.repoSlug') return args.repo === 'id:B' ? prRepo : null
    return pending.promise
  })
  render(<PlatformRepositoryOverview data={data} />)
  await row('前端').findByText('1 个文件有改动')
  expect(row('服务端').getByText('正在读取远端状态…')).toBeTruthy()
  mocks.rpc.mockRejectedValue(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: '刷新仓库状态' }))
  await row('服务端').findByText('远端状态未知')
  await act(async () => pending.resolve({ kind: 'found', pr: review }))
  expect(row('服务端').queryByRole('link')).toBeNull()
})

it('keeps a known PR when its checks fail to load, and renders no overview for legacy projects', async () => {
  mocks.rpc.mockImplementation(async (_target, method, args) => {
    if (method === 'github.repoSlug') return args.repo === 'id:B' ? prRepo : null
    if (method === 'github.prForBranch') return { kind: 'found', pr: review }
    throw new Error('checks unavailable')
  })
  const view = render(<PlatformRepositoryOverview data={data} />)
  await row('服务端').findByText('检查状态未知')
  expect(row('服务端').getByRole('link', { name: /PR #12/ })).toBeTruthy()
  expect(row('服务端').queryByText('检查通过')).toBeNull()
  view.rerender(<PlatformRepositoryOverview data={{ ...data, target: { repoId: 'A' } }} />)
  expect(screen.queryByRole('region', { name: '仓库概览' })).toBeNull()
})

it('keeps an unavailable binding visible without reading a stale worktree or another host', async () => {
  mocks.state.fetchWorktrees.mockImplementation(async (repoId: string) => repoId === 'A')
  render(<PlatformRepositoryOverview data={data} />)
  await row('服务端').findByText('工作树不可用 · 远端状态未知')
  await row('前端').findByText('1 个文件有改动')
  expect(mocks.git.mock.calls.map(call => call[0].worktreeId)).toEqual(['tA'])
  expect(row('服务端').queryByRole('button', { name: '查看改动' })).toBeNull()
})

it('shows a dirty linked checkout beside its clean main worktree and navigates by checkout id', async () => {
  mocks.state.worktreesByRepo.A.push({
    ...tree('tA-linked', 'A'), path: '/linked/A', isMainWorktree: false, displayName: 'linked', branch: 'refs/heads/topic'
  })
  mocks.git.mockImplementation(async ({ worktreeId }) => ({
    upstreamStatus: { hasUpstream: false, ahead: 0, behind: 0 },
    entries: worktreeId === 'tA-linked' ? [{ path: 'changed' }] : [], didHitLimit: worktreeId === 'tA-linked'
  }))
  render(<PlatformRepositoryOverview data={data} />)
  await row('前端').findByText('工作树干净')
  await row('前端').findByText('至少 1 个文件有改动')
  const linked = row('前端').getByRole('heading', { name: 'linked' }).closest<HTMLElement>('[data-worktree-id]')
  if (!linked) throw new Error('Missing linked checkout')
  fireEvent.click(within(linked).getByRole('button', { name: '查看改动' }))
  expect(mocks.activate).toHaveBeenCalledWith('tA-linked', { executionHostId: hostId, providesInitialSurface: true })
  expect(within(linked).getByText('topic')).toBeTruthy()
})

it('keeps local reads moving while forge reads are saturated and cancels queued work on collapse', async () => {
  mocks.state.worktreesByRepo.A = Array.from({ length: 7 }, (_, i) => ({
    ...tree('checkout-' + i, 'A'), isMainWorktree: i === 0, displayName: 'checkout-' + i
  }))
  const gitGate = Promise.withResolvers<void>()
  const forgeGate = Promise.withResolvers<void>()
  onTestFinished(() => { gitGate.resolve(); forgeGate.resolve() })
  mocks.git.mockImplementation(async () => {
    await gitGate.promise
    return { entries: [{ path: 'modified' }], upstreamStatus: { hasUpstream: false, ahead: 0, behind: 0 } }
  })
  mocks.rpc.mockImplementation(async () => {
    await forgeGate.promise
    throw new Error('offline')
  })
  render(<PlatformRepositoryOverview data={data} />)
  await row('前端').findByText('checkout-6')
  expect(mocks.git).toHaveBeenCalledTimes(3)
  expect(mocks.rpc).toHaveBeenCalledTimes(3)
  await act(async () => gitGate.resolve())
  expect(row('前端').getAllByText('1 个文件有改动')).toHaveLength(7)
  fireEvent.click(screen.getByRole('button', { name: /仓库概览/ }))
  await act(async () => forgeGate.resolve())
  expect(mocks.rpc).toHaveBeenCalledTimes(3)
})

it('discards the former branch review when a worktree keeps its id but changes branches', async () => {
  const pending = Promise.withResolvers<unknown>()
  onTestFinished(() => pending.resolve(null))
  mocks.rpc.mockImplementation(async (_target, method, args) => {
    if (method === 'github.repoSlug') return args.repo === 'id:B' ? prRepo : null
    if (method === 'github.prForBranch') return args.branch === 'main' ? pending.promise : { kind: 'no-pr' }
    return [failed]
  })
  const view = render(<PlatformRepositoryOverview data={data} />)
  await row('服务端').findByText('工作树干净')
  mocks.state.worktreesByRepo.B = [{ ...tree('tB', 'B'), branch: 'refs/heads/release', head: 'release-head' }]
  view.rerender(<PlatformRepositoryOverview data={data} />)
  await row('服务端').findByText('当前分支无 PR')
  await act(async () => pending.resolve({ kind: 'found', pr: review }))
  expect(row('服务端').queryByRole('link')).toBeNull()
  expect(row('服务端').getByText('release')).toBeTruthy()
})

it('treats authoritative empty reviews separately and rejects a non-HTTP check target', async () => {
  mocks.rpc.mockImplementation(async (_target, method, args) => {
    if (method === 'github.repoSlug') return prRepo
    if (method === 'github.prForBranch') return args.repo === 'id:A' ? { kind: 'no-pr' } : { kind: 'found', pr: review }
    return [{ ...failed, url: 'file:///tmp/check.log' }]
  })
  render(<PlatformRepositoryOverview data={data} />)
  await row('前端').findByText('当前分支无 PR')
  await row('服务端').findByText('server-build')
  expect(row('服务端').queryByRole('link', { name: 'server-build' })).toBeNull()
})
