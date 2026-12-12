import { realpath } from 'node:fs/promises'
import { relative, isAbsolute, sep } from 'node:path'
import type { MarkdownMapReadOwner } from '../../../shared/rpc-contract/markdown-map-bound-read'
import { assertRuntimeFileMutationExpectation } from './file-mutation-expectation'
import type { ResolvedRuntimeFileTarget } from './file-target'

export function assertMarkdownMapReadOwner(
  target: ResolvedRuntimeFileTarget,
  expected?: MarkdownMapReadOwner
): void {
  if (!expected) return
  if (target.worktree.path !== expected.expectedRoot) throw new Error('Workspace root changed')
  assertRuntimeFileMutationExpectation(
    target.executionHostId,
    expected.expectedExecutionHostId,
    expected.expectedSshTargetId,
    expected.expectedSshConnectionGeneration
  )
}

export async function markdownMapCanonicalFile(root: string, path: string): Promise<string> {
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(path)])
  const local = relative(realRoot, realFile)
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) {
    throw new Error('File is outside the selected workspace')
  }
  return realFile
}
