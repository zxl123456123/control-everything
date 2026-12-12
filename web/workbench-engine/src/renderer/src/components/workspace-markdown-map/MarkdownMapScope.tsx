import { useSyncExternalStore } from 'react'
import { useAppStore } from '@/store'
import { captureEditorFileOperationProvenance } from '@/lib/editor-file-operation-owner'
import { onRuntimeEnvironmentRevisionsChanged } from '@/runtime/runtime-environment-revision'
import WorkspaceMarkdownMap from './WorkspaceMarkdownMap'

function subscribe(update: () => void) {
  const unsubscribeStore = useAppStore.subscribe(update)
  const unsubscribePairing = onRuntimeEnvironmentRevisionsChanged(update)
  return () => {
    unsubscribeStore()
    unsubscribePairing()
  }
}

function activationKey(worktreeId: string): string {
  const state = useAppStore.getState()
  const host = state.activeWorkspaceExecutionHostId
  const tree = state.getKnownWorktreeById(worktreeId, host ?? undefined)
  const identity = [worktreeId, host, tree?.instanceId, tree?.path, tree?.runtimeOwnerEnvironmentId]
  if (state.activeWorktreeId !== worktreeId || !tree) return JSON.stringify(identity)
  try {
    const provenance = captureEditorFileOperationProvenance(
      state,
      worktreeId,
      tree.runtimeOwnerEnvironmentId,
      tree.runtimeOwnerEnvironmentId !== undefined
    )
    return JSON.stringify([...identity, provenance])
  } catch {
    // Rendering this new activation lets the client display the ownership error.
    return JSON.stringify([...identity, 'unavailable'])
  }
}

/** Retire the entire view, including its mounted preview, when the host behind a tree changes. */
export default function MarkdownMapScope(props: { worktreeId: string; onClose: () => void }) {
  const key = useSyncExternalStore(subscribe, () => activationKey(props.worktreeId))
  return <WorkspaceMarkdownMap key={key} {...props} />
}
