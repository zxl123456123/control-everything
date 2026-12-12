import { beforeEach, expect, it, vi } from 'vitest'
import { openMarkdownMapClient } from './markdown-map-client'
import { MARKDOWN_MAP_BOUND_READ, MARKDOWN_MAP_VISIBLE_DISCOVERY } from '../../../shared/workspace-markdown-map'
const mocked = vi.hoisted(() => ({
  state: {
    activeWorktreeId: 'A',
    activeWorkspaceExecutionHostId: 'runtime:E',
    getKnownWorktreeById: () => ({ path: '/repo', runtimeOwnerEnvironmentId: 'E' })
  },
  rpc: vi.fn()
}))
vi.mock('@/store', () => ({ useAppStore: { getState: () => mocked.state } }))
vi.mock('./runtime-rpc-client', () => ({ callRuntimeRpc: mocked.rpc }))
vi.mock('@/lib/editor-file-operation-owner', () => ({
  captureEditorFileOperationProvenance: () => ({ generation: { runtimePairingRevision: 1 } }),
  getEditorFileOperationContext: () => ({
    target: {
      kind: 'environment',
      environmentId: mocked.state.activeWorkspaceExecutionHostId.slice(8)
    },
    expectedExecutionHostId: 'local',
    worktreeId: 'A',
    worktreePath: '/repo'
  })
}))
beforeEach(() => {
  mocked.rpc.mockReset()
  mocked.state.activeWorktreeId = 'A'
  mocked.state.activeWorkspaceExecutionHostId = 'runtime:E'
})
it('rejects an old environment before any list or read RPC', async () => {
  mocked.rpc.mockResolvedValue({ runtimeId: 'one', capabilities: [] })
  const client = await openMarkdownMapClient('A', new AbortController().signal)
  await expect(client.list()).rejects.toThrow('身份绑定')
  expect(mocked.rpc.mock.calls.map((row) => row[1])).toEqual(['status.get'])
})
it('rejects an owner-aware host that still exposes ignored documents', async () => {
  mocked.rpc.mockResolvedValue({ runtimeId: 'old', capabilities: [MARKDOWN_MAP_BOUND_READ] })
  const client = await openMarkdownMapClient('A', new AbortController().signal)
  await expect(client.list()).rejects.toThrow('忽略规则')
  expect(mocked.rpc.mock.calls.map((row) => row[1])).toEqual(['status.get'])
})
it('pins list to the checked tree, runtime and pairing; refuses a stale tree', async () => {
  mocked.rpc
    .mockResolvedValueOnce({ runtimeId: 'one', capabilities: [MARKDOWN_MAP_BOUND_READ, MARKDOWN_MAP_VISIBLE_DISCOVERY] })
    .mockResolvedValueOnce([])
  const client = await openMarkdownMapClient('A', new AbortController().signal)
  await expect(client.list()).resolves.toEqual([])
  expect(mocked.rpc).toHaveBeenLastCalledWith(
    { kind: 'environment', environmentId: 'E' },
    'files.listMarkdownDocuments',
    expect.objectContaining({
      worktree: 'id:A',
      mapOwner: expect.objectContaining({ expectedRoot: '/repo', expectedExecutionHostId: 'local' })
    }),
    expect.objectContaining({
      expectedEnvironmentRuntimeId: 'one',
      expectedEnvironmentPairingRevision: 1
    })
  )
  mocked.state.activeWorktreeId = 'B'
  await expect(client.read('README.md')).rejects.toThrow('已切换')
  expect(mocked.rpc).toHaveBeenCalledTimes(2)
})

it('refuses a delayed capability response after switching to a host with the same root', async () => {
  const status = Promise.withResolvers<{ runtimeId: string; capabilities: string[] }>()
  mocked.rpc.mockReturnValueOnce(status.promise)
  const original = openMarkdownMapClient('A', new AbortController().signal)
  mocked.state.activeWorkspaceExecutionHostId = 'runtime:F'
  status.resolve({ runtimeId: 'old-runtime', capabilities: [MARKDOWN_MAP_BOUND_READ, MARKDOWN_MAP_VISIBLE_DISCOVERY] })
  await expect(original).rejects.toThrow('已切换')
  expect(mocked.rpc.mock.calls.map((call) => call[1])).toEqual(['status.get'])
  mocked.rpc
    .mockResolvedValueOnce({ runtimeId: 'new-runtime', capabilities: [MARKDOWN_MAP_BOUND_READ, MARKDOWN_MAP_VISIBLE_DISCOVERY] })
    .mockResolvedValueOnce([])
  const current = await openMarkdownMapClient('A', new AbortController().signal)
  await current.list()
  expect(mocked.rpc).toHaveBeenLastCalledWith(
    { kind: 'environment', environmentId: 'F' },
    'files.listMarkdownDocuments',
    expect.objectContaining({
      worktree: 'id:A',
      mapOwner: expect.objectContaining({ expectedRoot: '/repo' })
    }),
    expect.objectContaining({ expectedEnvironmentRuntimeId: 'new-runtime' })
  )
})

it('discards the first activation receipt when A → B → A uses the same physical path string', async () => {
  const status = { runtimeId: 'active-runtime', capabilities: [MARKDOWN_MAP_BOUND_READ, MARKDOWN_MAP_VISIBLE_DISCOVERY] }
  const delayed = Promise.withResolvers<unknown>()
  mocked.rpc.mockResolvedValueOnce(status).mockReturnValueOnce(delayed.promise)
  const first = new AbortController()
  const client = await openMarkdownMapClient('A', first.signal)
  const receipt = client.call('files.commitMarkdownMap', { baseline: 'missing' })
  expect(mocked.rpc.mock.calls[1][2]).toMatchObject({
    worktree: 'id:A',
    mapOwner: { expectedRoot: '/repo' }
  })
  first.abort()
  mocked.state.activeWorktreeId = 'B'
  const b = new AbortController()
  mocked.rpc.mockResolvedValueOnce(status).mockResolvedValueOnce([])
  const second = await openMarkdownMapClient('B', b.signal)
  await second.list()
  expect(mocked.rpc.mock.calls[3][2]).toMatchObject({ worktree: 'id:B' })
  b.abort()
  mocked.state.activeWorktreeId = 'A'
  mocked.rpc.mockResolvedValueOnce(status).mockResolvedValueOnce([])
  const third = await openMarkdownMapClient('A', new AbortController().signal)
  await third.list()
  delayed.resolve({ status: 'saved' })
  await expect(receipt).rejects.toMatchObject({ name: 'AbortError' })
  expect(mocked.rpc.mock.calls[5][2]).toMatchObject({ worktree: 'id:A' })
  expect(
    mocked.rpc.mock.calls.filter((call) => call[1] === 'files.commitMarkdownMap')
  ).toHaveLength(1)
})
