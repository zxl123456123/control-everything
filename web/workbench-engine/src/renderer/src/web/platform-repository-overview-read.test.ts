import { beforeEach, expect, it, vi } from 'vitest'
import type { Repo } from '../../../shared/repo-types'
import type { Worktree } from '../../../shared/worktree/types'
import { readRepositoryReview, readWorkingChanges } from './platform-repository-overview-read'

const mocks = vi.hoisted(() => ({ git: vi.fn(), rpc: vi.fn(), hosted: vi.fn() }))
vi.mock('@/runtime/runtime-git-status-client', () => ({ getRuntimeGitStatus: mocks.git }))
vi.mock('@/runtime/runtime-rpc-client', () => ({ callRuntimeRpc: mocks.rpc }))
vi.mock('@/lib/hosted-review-repo-read', () => ({ readHostedReviewForRepo: mocks.hosted }))

const host = 'env-1'
const repo = { id: 'B', path: '/service', executionHostId: 'runtime:env-1' } as Repo
const tree = { id: 'B-tree', branch: 'refs/heads/main', path: '/service', head: 'local-head',
  linkedPR: 81, linkedGitLabMR: 81 } as Worktree
const signal = new AbortController().signal
const mr = { provider: 'gitlab', number: 4, title: 'Review', url: 'https://gitlab.test/group/service/-/merge_requests/4' }
const item = { type: 'mr', number: 4, title: 'Current title', url: mr.url, branchName: 'main' }
const failedJob = { id: 13, name: 'unit', stage: 'build', status: 'failed', webUrl: 'https://gitlab.test/group/service/-/jobs/13' }
const read = () => readRepositoryReview(host, repo, tree, signal, true)

beforeEach(() => {
  vi.resetAllMocks()
  mocks.hosted.mockResolvedValue(mr)
})

it('distinguishes a failed Git status scan from a clean repository with no upstream', async () => {
  mocks.git.mockResolvedValueOnce({ entries: [] })
    .mockResolvedValueOnce({ entries: [], upstreamStatus: { hasUpstream: false, ahead: 0, behind: 0 } })
    .mockResolvedValueOnce({ entries: [{ path: 'partial' }] })
  await expect(readWorkingChanges(host, tree, signal)).resolves.toBe('本地改动未知')
  await expect(readWorkingChanges(host, tree, signal)).resolves.toBe('工作树干净')
  await expect(readWorkingChanges(host, tree, signal)).resolves.toBe('至少 1 个文件有改动')
})

it('looks up the current branch instead of its previous pinned GitHub PR', async () => {
  mocks.rpc.mockResolvedValueOnce({ owner: 'group', repo: 'service' }).mockResolvedValueOnce({ kind: 'no-pr' })
  await expect(read()).resolves.toEqual({ kind: 'no-pr' })
  expect(mocks.rpc.mock.calls[1][2]).toEqual({ repo: 'id:B', branch: 'main', currentHeadOid: 'local-head', reason: 'manual' })
  expect(mocks.rpc).toHaveBeenCalledTimes(2)
})

it('reads GitLab jobs for the MR project, iid and execution host', async () => {
  mocks.rpc.mockResolvedValueOnce(null).mockResolvedValueOnce({ item, pipelineJobs: [failedJob] })
  const result = await read()
  expect(result).toMatchObject({ kind: 'review', review: { title: 'Current title' }, checks: [
    { name: 'build: unit', conclusion: 'failure', url: failedJob.webUrl, gitlabJobId: 13 }
  ] })
  expect(mocks.rpc.mock.calls[1]).toEqual([{ kind: 'environment', environmentId: host }, 'gitlab.workItemDetails',
    { repo: 'id:B', type: 'mr', iid: 4, projectRef: { host: 'gitlab.test', path: 'group/service' }, includeReviewDetails: false },
    { signal, timeoutMs: 30_000 }])
})

it('preserves an explicitly historical MR link on disconnection and rejects a changed branch', async () => {
  mocks.rpc.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'))
  await expect(read()).resolves.toEqual({ kind: 'review', review: mr, lastKnown: true, checks: null })
  mocks.rpc.mockResolvedValueOnce(null).mockResolvedValueOnce({ item: { ...item, branchName: 'other' }, pipelineJobs: [failedJob] })
  await expect(read()).resolves.toEqual({ kind: 'unknown' })
})

it('keeps GitLab job lookup failures distinct from a missing pipeline', async () => {
  mocks.rpc.mockResolvedValueOnce(null).mockResolvedValueOnce({ item, pipelineJobs: [] })
  await expect(read()).resolves.toMatchObject({ kind: 'review', checks: null })
  mocks.rpc.mockResolvedValueOnce(null).mockResolvedValueOnce({ item })
  await expect(read()).resolves.toMatchObject({ kind: 'review', checks: [] })
})

it('requires matching head evidence when the GitLab MR branch belongs to another fork', async () => {
  const fork = { ...item, isCrossRepository: true }
  mocks.rpc.mockResolvedValueOnce(null).mockResolvedValueOnce({ item: fork, headSha: 'unrelated', pipelineJobs: [failedJob] })
  await expect(read()).resolves.toEqual({ kind: 'unknown' })
  mocks.rpc.mockResolvedValueOnce(null).mockResolvedValueOnce({ item: fork, headSha: tree.head, pipelineJobs: [failedJob] })
  await expect(read()).resolves.toMatchObject({ kind: 'review', checks: [{ url: failedJob.webUrl }] })
})

it('labels a provider result without a fresh detail lookup as last known', async () => {
  const review = { ...mr, provider: 'gitea', url: 'https://forge.test/group/service/pulls/4' }
  mocks.hosted.mockResolvedValue(review)
  mocks.rpc.mockResolvedValue(null)
  await expect(read()).resolves.toEqual({ kind: 'review', review, checks: null, lastKnown: true })
})
