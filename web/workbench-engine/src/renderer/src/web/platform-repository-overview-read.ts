import { getRuntimeGitStatus } from '@/runtime/runtime-git-status-client'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { readHostedReviewForRepo } from '@/lib/hosted-review-repo-read'
import type { GitHubRepositoryIdentity } from '../../../shared/github/pull-request-types'
import type { PRRefreshOutcome } from '../../../shared/github/pull-request-refresh-types'
import type { PRCheckDetail } from '../../../shared/github/check-types'
import type { HostedReviewInfo } from '../../../shared/hosted-review'
import type { GitLabWorkItemDetails } from '../../../shared/gitlab-types'
import { gitLabPipelineJobsToPRChecks } from '../../../shared/gitlab-pipeline-checks'
import { parseGitLabIssueOrMRLink } from '../../../shared/new-workspace/gitlab-links'
import { hostedReviewInfoFromGitHubPRInfo } from '../../../shared/hosted-review-github'
import { getWorktreeGitIdentityDisplay } from '../../../shared/worktree/git-identity-display'
import { isGitHubPRSuppressed } from '../../../shared/worktree/github-pr-suppression'
import type { Repo } from '../../../shared/repo-types'
import type { Worktree } from '../../../shared/worktree/types'

export async function readWorkingChanges(environmentId: string, tree: Worktree, signal: AbortSignal) {
  const status = await getRuntimeGitStatus({
    target: { kind: 'environment', environmentId },
    worktreeId: tree.id,
    worktreePath: tree.path
  }, { includeLineStats: false, signal })
  const files = new Set(status.entries.map((entry) => entry.path)).size
  // A failed porcelain scan can return its partial entries without upstreamStatus.
  if (!files) return status.upstreamStatus ? '工作树干净' : '本地改动未知'
  return (status.didHitLimit || !status.upstreamStatus ? '至少 ' : '') + files + ' 个文件有改动'
}

export type RepositoryReview =
  | { kind: 'unknown' | 'no-pr' }
  | { kind: 'review'; review: HostedReviewInfo; checks: PRCheckDetail[] | null; lastKnown?: boolean }

async function readGitLabReview(
  environmentId: string, repoId: string, branch: string, head: string,
  review: HostedReviewInfo, signal: AbortSignal
): Promise<RepositoryReview> {
  const link = parseGitLabIssueOrMRLink(review.url)
  if (!link || link.type !== 'mr' || link.number !== review.number) return { kind: 'unknown' }
  const details = await callRuntimeRpc<GitLabWorkItemDetails | null>(
    { kind: 'environment', environmentId }, 'gitlab.workItemDetails',
    { repo: 'id:' + repoId, type: 'mr', iid: link.number, projectRef: link.slug, includeReviewDetails: false },
    { signal, timeoutMs: 30_000 }
  ).catch(() => null)
  if (!details) return { kind: 'review', review, checks: null, lastKnown: true }
  const { item, pipelineJobs } = details
  if (item.type !== 'mr' || item.number !== review.number || item.url !== review.url || item.branchName !== branch ||
      (item.isCrossRepository && (!head || details.headSha !== head))) {
    return { kind: 'unknown' }
  }
  // Missing jobs means no head pipeline. An empty list can also mean the jobs request failed.
  const checks = pipelineJobs?.length === 0 ? null : gitLabPipelineJobsToPRChecks(pipelineJobs ?? [])
  return { kind: 'review', review: { ...review, title: item.title }, checks }
}

export async function readRepositoryReview(
  environmentId: string, repo: Repo, tree: Worktree, signal: AbortSignal, manual: boolean
): Promise<RepositoryReview> {
  const identity = getWorktreeGitIdentityDisplay(tree)
  if (identity?.kind !== 'branch') return { kind: 'unknown' }

  const target = { kind: 'environment' as const, environmentId }
  const selector = 'id:' + repo.id
  const options = { signal, timeoutMs: 30_000 }
  const slug = await callRuntimeRpc<GitHubRepositoryIdentity | null>(
    target, 'github.repoSlug', { repo: selector }, options
  )
  if (!slug) {
    const review = await readHostedReviewForRepo(repo, {
      branch: identity.branchName, currentHeadOid: tree.head, force: manual
    })
    if (!review || review.provider === 'github' || review.provider === 'unsupported') return { kind: 'unknown' }
    if (review.provider === 'gitlab') {
      return readGitLabReview(environmentId, repo.id, identity.branchName, tree.head, review, signal)
    }
    // Other forges can retain their last review during outages without indicating freshness.
    return { kind: 'review', review, checks: null, lastKnown: true }
  }

  // The generic review cache may return its last PR on a provider error.
  // The GitHub branch lookup scopes the head repository and resolves tracked branch aliases.
  // A saved PR number would take precedence even after the user switches branches.
  const result = await callRuntimeRpc<PRRefreshOutcome>(target, 'github.prForBranch', {
    repo: selector, branch: identity.branchName, currentHeadOid: tree.head,
    reason: manual ? 'manual' : 'visible'
  }, options)
  if (result.kind === 'upstream-error') return { kind: 'unknown' }
  if (result.kind === 'no-pr' || isGitHubPRSuppressed(tree, result.pr.number)) return { kind: 'no-pr' }
  const review = hostedReviewInfoFromGitHubPRInfo(result.pr)
  if (!review.githubRepository || !review.headSha) return { kind: 'review', review, checks: null }
  try {
    const checks = await callRuntimeRpc<PRCheckDetail[]>(target, 'github.prChecks', {
      repo: selector, prNumber: review.number, prRepo: review.githubRepository,
      headSha: review.headSha, noCache: manual
    }, options)
    return { kind: 'review', review, checks }
  } catch {
    return { kind: 'review', review, checks: null }
  }
}
