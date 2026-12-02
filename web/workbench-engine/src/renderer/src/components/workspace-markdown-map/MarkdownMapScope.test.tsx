// @vitest-environment happy-dom
import { useEffect, useState } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import MarkdownMapScope from './MarkdownMapScope'

const state = vi.hoisted(() => ({
  root: '/repo',
  generation: 1,
  storeEvent: () => {},
  pairingEvent: () => {},
  opened: vi.fn(),
  retired: vi.fn()
}))
vi.mock('@/store', () => ({
  useAppStore: {
    subscribe: (listener: () => void) => {
      state.storeEvent = listener
      return () => {}
    },
    getState: () => ({
      activeWorktreeId: 'same-tree',
      activeWorkspaceExecutionHostId: 'runtime:E',
      getKnownWorktreeById: () => ({ path: state.root, runtimeOwnerEnvironmentId: 'E' })
    })
  }
}))
vi.mock('@/runtime/runtime-environment-revision', () => ({
  onRuntimeEnvironmentRevisionsChanged: (listener: () => void) => {
    state.pairingEvent = listener
    return () => {}
  }
}))
vi.mock('@/lib/editor-file-operation-owner', () => ({
  captureEditorFileOperationProvenance: () => ({
    generation: { runtimeConnectionGeneration: state.generation }
  })
}))
vi.mock('./WorkspaceMarkdownMap', () => ({
  default: function Probe() {
    const [openedAt] = useState(() => state.root + ':' + state.generation)
    useEffect(() => {
      state.opened(openedAt)
      return () => {
        state.retired(openedAt)
      }
    }, [openedAt])
    return <article>{openedAt}</article>
  }
}))
beforeEach(() => {
  vi.clearAllMocks()
  state.root = '/repo'
  state.generation = 1
})
afterEach(cleanup)

it.each(['store', 'pairing'] as const)(
  'reprobes the same worktree after a %s generation change',
  (event) => {
    render(<MarkdownMapScope worktreeId="same-tree" onClose={() => {}} />)
    expect(screen.getByText('/repo:1')).toBeTruthy()
    act(() => {
      state.generation++
      if (event === 'pairing') state.pairingEvent()
      else state.storeEvent()
    })
    expect(screen.queryByText('/repo:1')).toBeNull()
    expect(screen.getByText('/repo:2')).toBeTruthy()
    expect(state.retired).toHaveBeenCalledWith('/repo:1')
    expect(state.opened).toHaveBeenCalledTimes(2)
  }
)

it('retires a changed root even with the same tree id and owner', () => {
  render(<MarkdownMapScope worktreeId="same-tree" onClose={() => {}} />)
  act(() => {
    state.root = '/other'
    state.storeEvent()
  })
  expect(screen.queryByText('/repo:1')).toBeNull()
  expect(screen.getByText('/other:1')).toBeTruthy()
})
