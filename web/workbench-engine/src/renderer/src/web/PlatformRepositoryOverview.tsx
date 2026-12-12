import { useEffect, useId, useState } from 'react'
import { ChevronDown, ExternalLink, FolderGit2, GitBranch, RefreshCw } from 'lucide-react'
import { useAppStore } from '@/store'
import { selectWorkspaceByHostTarget, selectWorktreesByRepo } from '@/store/workspace-record-selectors'
import { activateAndRevealWorktree } from '@/lib/worktree-activation'
import { worktreeOwnerHostIds } from '@/lib/worktree-runtime-owner-index'
import { getRepoExecutionHostId, toRuntimeExecutionHostId } from '../../../shared/execution-host'
import { PrioritySemaphore } from '../../../shared/priority-semaphore'
import { normalizeExternalBrowserUrl } from '../../../shared/browser-url'
import { classifyCheckOutcome, summarizeProviderChecks } from '../../../shared/provider-check-summary'
import { hostWorktreeTarget } from '../../../shared/worktree/host-qualified-identity'
import { getWorktreeGitIdentityDisplay } from '../../../shared/worktree/git-identity-display'
import type { Repo } from '../../../shared/repo-types'
import type { Worktree } from '../../../shared/worktree/types'
import type { PlatformProjectBootstrap } from './platform-project-bootstrap'
import { readRepositoryReview, readWorkingChanges, type RepositoryReview } from './platform-repository-overview-read'
import './platform-repository-overview.css'

type Binding = NonNullable<PlatformProjectBootstrap['target']['repositories']>[number]

// Keep slower forge requests from occupying the slots needed by local file status.
const localReads = new PrioritySemaphore(3)
const remoteReads = new PrioritySemaphore(3)

async function readWithLimit<T>(limit: PrioritySemaphore, signal: AbortSignal, read: () => Promise<T>) {
  const release = await limit.acquire(0, signal)
  try {
    signal.throwIfAborted()
    return await read()
  } finally {
    release()
  }
}

function BranchLabel({ tree }: { tree: Worktree }) {
  const identity = getWorktreeGitIdentityDisplay(tree)
  const label = identity?.kind === 'branch' ? identity.branchName : identity?.sidebarLabel
  return <span className="platform-repo-branch"><GitBranch size={12} aria-hidden="true" />{label || '分支未知'}</span>
}

function ExternalReviewLink({ url, children }: { url: string | null; children: React.ReactNode }) {
  const href = url && /^https?:\/\//i.test(url) ? normalizeExternalBrowserUrl(url) : null
  return href
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}<ExternalLink size={12} aria-hidden="true" /></a>
    : <span>{children}</span>
}

function RemoteReview({ result }: { result: RepositoryReview | undefined }) {
  if (!result) return <span>正在读取远端状态…</span>
  if (result.kind === 'unknown') return <span>远端状态未知</span>
  if (result.kind !== 'review') return <span>当前分支无 PR</span>
  const { review, checks } = result
  const summary = checks && summarizeProviderChecks(checks)
  const label = summary?.state === 'failure' ? summary.failed + ' 项检查失败'
    : summary?.state === 'pending' ? summary.pending + ' 项检查进行中'
    : summary?.state === 'success' ? '检查通过'
    : summary?.state === 'none' ? '暂无检查'
    : summary?.state === 'neutral' ? '检查未给出结论'
    : '检查状态未知'
  return <>
    {result.lastKnown && <span>上次已知</span>}
    <ExternalReviewLink url={review.url}>{review.provider === 'gitlab' ? 'MR' : 'PR'} #{review.number} {review.title}</ExternalReviewLink>
    <span data-outcome={summary?.state}>{label}</span>
    {checks?.filter(check => classifyCheckOutcome(check) === 'failed').map((check, index) =>
      <ExternalReviewLink key={check.checkRunId ?? [check.name, index].join('/')} url={check.url}>
        {check.name}
      </ExternalReviewLink>
    )}
  </>
}

function WorktreeStatus({ repo, tree, environmentId, manual }: {
  repo: Repo; tree: Worktree; environmentId: string; manual: boolean
}) {
  const [changes, setChanges] = useState('正在读取改动…')
  const [remote, setRemote] = useState<RepositoryReview>()
  const [navigationError, setNavigationError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void readWithLimit(localReads, signal, () => readWorkingChanges(environmentId, tree, signal))
      .catch(() => '本地改动未知')
      .then(value => { if (!signal.aborted) setChanges(value) })
    void readWithLimit(remoteReads, signal, () => readRepositoryReview(environmentId, repo, tree, signal, manual))
      .catch((): RepositoryReview => ({ kind: 'unknown' }))
      .then(value => { if (!signal.aborted) setRemote(value) })
    return () => controller.abort()
  }, [environmentId, repo, tree, manual])

  const showChanges = () => {
    const state = useAppStore.getState()
    const hostId = toRuntimeExecutionHostId(environmentId)
    const current = selectWorkspaceByHostTarget(state, hostWorktreeTarget({ id: tree.id, hostId }))
    if (!current || current.repoId !== repo.id || current.instanceId !== tree.instanceId ||
        current.removing || current.prunable || current.isArchived ||
        !activateAndRevealWorktree(tree.id, { executionHostId: hostId, providesInitialSurface: true })) {
      setNavigationError(true)
      return
    }
    state.setRightSidebarTab('source-control')
    state.setRightSidebarOpen(true)
  }
  return <>
    <div className="platform-repo-local"><span>{changes}</span><button type="button" onClick={showChanges}>查看改动</button></div>
    <div className="platform-repo-remote"><RemoteReview result={remote} /></div>
    {navigationError && <p role="status">工作树已变化，请刷新仓库状态。</p>}
  </>
}

function RepositoryBinding({ binding, environmentId, revision, showBindingId }: {
  binding: Binding; environmentId: string; revision: number; showBindingId: boolean
}) {
  const hostId = toRuntimeExecutionHostId(environmentId)
  const repo = useAppStore(state => state.repos.find(row => row.id === binding.repoId &&
    !row.connectionId && getRepoExecutionHostId(row) === hostId))
  const catalog = useAppStore(state => binding.repoId ? selectWorktreesByRepo(state)[binding.repoId] : undefined)
  const [listing, setListing] = useState<{ revision: number; available: boolean }>()
  const fetchWorktrees = useAppStore(state => state.fetchWorktrees)
  useEffect(() => {
    if (!repo || repo.kind === 'folder') return
    let active = true
    void fetchWorktrees(repo.id, { executionHostId: hostId, suppressRemoteLineageRefresh: true })
      .then(available => { if (active) setListing({ revision, available }) })
      .catch(() => { if (active) setListing({ revision, available: false }) })
    return () => { active = false }
  }, [fetchWorktrees, hostId, repo?.id, repo?.kind, revision])
  const trees = (listing?.revision === revision && listing.available ? catalog : undefined)?.filter(tree => tree.repoId === repo?.id && !tree.prunable && !tree.removing &&
    !tree.isBare && !tree.isArchived && worktreeOwnerHostIds(tree).includes(hostId)) ?? []
  const single = trees.length === 1 ? trees[0] : undefined
  return <article className="platform-repo-binding" data-binding-id={binding.bindingId}>
    <div className="platform-repo-heading">
      <FolderGit2 size={16} aria-hidden="true" />
      <h3 title={repo?.path}>{binding.name}{showBindingId && <small> · {binding.bindingId}</small>}</h3>
      {single && <BranchLabel tree={single} />}
    </div>
    {repo && trees.length > 0 ? trees.map(tree => {
      const showName = !single || !tree.isMainWorktree
      const name = tree.displayName || tree.path
      return <div className="platform-repo-tree" data-worktree-id={tree.id} key={JSON.stringify([
        revision, tree.id, tree.path, tree.instanceId, tree.branch, tree.head, tree.linkedPR,
        tree.suppressedGitHubPR, tree.linkedGitLabMR, tree.linkedBitbucketPR, tree.linkedAzureDevOpsPR, tree.linkedGiteaPR
      ])}>
        {showName && <div className="platform-repo-tree-heading">
          <h4 title={tree.path}>{name}</h4>
          {!single && <BranchLabel tree={tree} />}
        </div>}
        <WorktreeStatus repo={repo} tree={tree} environmentId={environmentId} manual={revision > 0} />
      </div>
    }) : <p>{!repo || repo.kind === 'folder' || listing?.revision === revision ? '工作树不可用 · 远端状态未知' : '正在读取工作树…'}</p>}
  </article>
}

export default function PlatformRepositoryOverview({ data }: { data: PlatformProjectBootstrap }) {
  const [expanded, setExpanded] = useState(true)
  const [revision, setRevision] = useState(0)
  const contentId = useId()
  const bindings = data.target.repositories
  if (!bindings || bindings.length < 2) return null
  return <section className="platform-repo-overview" aria-label="仓库概览">
    <div className="platform-repo-toolbar">
      <button type="button" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}>
        <ChevronDown size={14} aria-hidden="true" />仓库概览 <span>{bindings.length}</span>
      </button>
      {expanded && <button type="button" aria-label="刷新仓库状态" onClick={() => setRevision(value => value + 1)}>
        <RefreshCw size={13} aria-hidden="true" />刷新
      </button>}
    </div>
    {expanded && <div id={contentId} className="platform-repo-grid">
      {bindings.map(binding => <RepositoryBinding key={JSON.stringify([data.project.id, data.runtime.environmentId, binding.bindingId, binding.repoId])}
        binding={binding} environmentId={data.runtime.environmentId} revision={revision}
        showBindingId={bindings.some(other => other.bindingId !== binding.bindingId && other.name === binding.name)} />)}
    </div>}
  </section>
}
