import type { MarkdownDocument } from '../../../shared/filesystem-entry-types'
import type { SearchResult } from '../../../shared/code-search-types'
import type { RuntimeStatus, RuntimeFileReadChunkResult } from '../../../shared/runtime-types'
import {
  MARKDOWN_MAP_FILE,
  MARKDOWN_MAP_BOUND_READ,
  MARKDOWN_MAP_VISIBLE_DISCOVERY,
  isMarkdownMapPath
} from '../../../shared/workspace-markdown-map'
import {
  captureEditorFileOperationProvenance,
  getEditorFileOperationContext
} from '@/lib/editor-file-operation-owner'
import { isPairedWebClientWindow } from '@/lib/desktop-window-chrome'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from './runtime-rpc-client'
import { toRuntimeWorktreeSelector } from './runtime-worktree-selector'

export function assertMapReadCapability(
  capabilities: readonly string[] | undefined,
  uniqueNativeRoot: boolean
): void {
  if (!capabilities?.includes(MARKDOWN_MAP_BOUND_READ) && !uniqueNativeRoot) {
    throw new Error('当前工作区宿主尚不支持身份绑定的文档读取')
  }
}

export async function openMarkdownMapClient(worktreeId: string, signal: AbortSignal) {
  const state = useAppStore.getState()
  const hostId = state.activeWorkspaceExecutionHostId
  const tree = state.getKnownWorktreeById(worktreeId, hostId ?? undefined)
  if (!tree || state.activeWorktreeId !== worktreeId) throw new Error('当前工作树不可用')
  const provenance = captureEditorFileOperationProvenance(
    state,
    worktreeId,
    tree.runtimeOwnerEnvironmentId,
    tree.runtimeOwnerEnvironmentId !== undefined
  )
  const source = { worktreeId, operationProvenance: provenance }
  const context = getEditorFileOperationContext(state, source, tree.path)
  if (context.target.kind === 'local' && isPairedWebClientWindow())
    throw new Error('无法确认工作区所属设备')
  const beforeSend = () => {
    signal.throwIfAborted()
    const live = useAppStore.getState()
    if (
      live.activeWorktreeId !== worktreeId ||
      live.activeWorkspaceExecutionHostId !== hostId ||
      live.getKnownWorktreeById(worktreeId, hostId ?? undefined)?.path !== tree.path
    ) {
      throw new Error('当前工作树已切换')
    }
    getEditorFileOperationContext(live, source, tree.path)
  }
  const options = {
    signal,
    beforeSend,
    timeoutMs: 15_000,
    expectedEnvironmentPairingRevision: provenance.generation.runtimePairingRevision
  }
  const status = await callRuntimeRpc<RuntimeStatus>(
    context.target,
    'status.get',
    undefined,
    options
  )
  beforeSend()
  const native =
    context.target.kind === 'local' &&
    context.expectedExecutionHostId === 'local' &&
    provenance.ownershipProjection === 'explicit' &&
    !isPairedWebClientWindow()
  const owner = {
    expectedExecutionHostId: context.expectedExecutionHostId,
    expectedRoot: tree.path,
    expectedSshTargetId: context.expectedSshTargetId,
    expectedSshConnectionGeneration: context.expectedSshConnectionGeneration
  }
  const selector = toRuntimeWorktreeSelector(worktreeId)
  async function call<T>(
    method: string,
    params: Record<string, unknown> = {},
    operationSignal = signal
  ): Promise<T> {
    beforeSend()
    assertMapReadCapability(status.capabilities, native)
    if (!status.capabilities?.includes(MARKDOWN_MAP_VISIBLE_DISCOVERY)) {
      throw new Error('请更新工作区宿主，以按忽略规则浏览文档导图')
    }
    const result = await callRuntimeRpc<T>(
      context.target,
      method,
      { ...params, worktree: selector, mapOwner: owner },
      {
        ...options,
        signal: operationSignal,
        expectedEnvironmentRuntimeId: status.runtimeId
      }
    )
    beforeSend()
    operationSignal.throwIfAborted()
    return result
  }
  async function readBytes(relativePath: string, operationSignal = signal): Promise<Uint8Array> {
    if (relativePath !== MARKDOWN_MAP_FILE && !isMarkdownMapPath(relativePath))
      throw new Error('无效的文档路径')
    const pages: Uint8Array[] = []
    let size = 0
    const limit = 10 * 1024 * 1024
    for (;;) {
      const page = await call<RuntimeFileReadChunkResult>(
        'files.readChunk',
        {
          relativePath,
          offset: size,
          length: Math.min(256 * 1024, limit - size + 1)
        },
        operationSignal
      )
      const bytes = Uint8Array.from(atob(page.contentBase64), (ch) => ch.charCodeAt(0))
      if (bytes.length !== page.bytesRead || (!page.eof && bytes.length === 0))
        throw new Error('文档读取不完整')
      size += bytes.length
      if (size > limit) throw new Error('文档超过 10 MiB 读取上限')
      pages.push(bytes)
      if (page.eof) break
    }
    const content = new Uint8Array(size)
    let offset = 0
    for (const bytes of pages) {
      content.set(bytes, offset)
      offset += bytes.length
    }
    return content
  }
  return {
    readBytes,
    // A reconnect to the same authenticated runtime can recover this file's pending draft.
    // Requests still carry the captured transport generation, checked by beforeSend.
    scopeKey: JSON.stringify([
      context.target,
      status.runtimeId,
      provenance.generation.runtimePairingRevision,
      context.connectionId,
      owner,
      tree.instanceId,
      worktreeId
    ]),
    worktreeId,
    rootPath: tree.path,
    treeLabel:
      tree.displayName ||
      tree.branch?.replace(/^refs\/heads\//, '') ||
      tree.path.split(/[\\/]/).pop() ||
      worktreeId,
    detachedHead: !tree.branch ? tree.head?.slice(0, 8) : undefined,
    repoId: tree.repoId,
    runtimeId: status.runtimeId,
    context,
    owner,
    capabilities: status.capabilities ?? [],
    call,
    list: (operationSignal = signal) => call<MarkdownDocument[]>('files.listMarkdownDocuments', {}, operationSignal),
    search: (query: string, operationSignal = signal) =>
      call<SearchResult>(
        'files.search',
        {
          query,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false
        },
        operationSignal
      ),
    read: async (relativePath: string, operationSignal = signal): Promise<string> => {
      if (!isMarkdownMapPath(relativePath)) throw new Error('无效的 Markdown 路径')
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await readBytes(relativePath, operationSignal)
      )
    }
  }
}
export type MarkdownMapClient = Awaited<ReturnType<typeof openMarkdownMapClient>>
