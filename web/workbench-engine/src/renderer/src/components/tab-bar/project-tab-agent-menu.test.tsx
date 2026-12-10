// @vitest-environment happy-dom
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { makeWorktree, TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'
import { useAgentDetectionTargetForWorktree } from '@/hooks/useAgentDetectionTarget'
import type { AgentDetectionTarget } from '@/hooks/useDetectedAgents'
import { setLocalRuntimeCapabilitiesForTests } from '@/runtime/local-runtime-capabilities'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/runtime-environment-revision'
import { readHostAgentLaunchSettings } from '@/components/settings/agent-launch-settings-transport'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { resolvePlatformSettingsTarget } from '@/web/platform-settings-navigation'
import { buildSettingsNavigationMetadata } from '@/hooks/useSettingsNavigationMetadata'
import { getDefaultSettings } from '../../../../shared/constants'
import { projectAgentLaunchSettings } from '../../../../shared/agent-launch-settings'
import type { SshConnectionStatus } from '../../../../shared/ssh-types'
import {
  runtimeEnvironmentStatusFromSnapshot,
  type RuntimeHostStatusSnapshot
} from '../../../../shared/runtime-host-status'
import { findMatchingTabAgentLaunchOptions } from './tab-agent-launch-options'
import { ProjectedAgentMenuItems, QuickLaunchAgentMenuItems } from './QuickLaunchButton'
import { useTabBarCreateMenuController } from './use-tab-bar-create-menu-controller'

vi.mock('@/components/settings/agent-launch-settings-transport', () => ({
  readHostAgentLaunchSettings: vi.fn()
}))
vi.mock('@/lib/launch-agent-in-new-tab', () => ({ launchAgentInNewTab: vi.fn() }))
vi.mock('@/hooks/useShortcutLabel', () => ({ useOptionalShortcutLabel: () => null }))
const inventory = vi.hoisted(() => ({ server: ['gemini', 'codex'] }))
vi.mock('@/hooks/useDetectedAgents', () => ({
  useDetectedAgents: (target?: AgentDetectionTarget) => ({
    detectedIds: !target ? null : target.kind === 'local' ? ['codex'] : inventory.server
  })
}))
vi.mock('@/components/ui/dropdown-menu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/dropdown-menu')>()),
  DropdownMenuItem: ({
    children,
    title,
    disabled,
    onSelect
  }: {
    children: ReactNode
    title?: string
    disabled?: boolean
    onSelect?: () => void
  }) => (
    <button type="button" title={title} disabled={disabled} onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuShortcut: () => null
}))

const initial = useAppStore.getState()
const worktree = makeWorktree({
  id: 'repo1::/test/project',
  repoId: TEST_REPO.id,
  path: '/test/project',
  hostId: 'runtime:build'
})
const localSettings: ReturnType<typeof getDefaultSettings> = {
  ...getDefaultSettings('/test'),
  experimentalNativeChat: false,
  disabledTuiAgents: ['gemini'],
  agentCmdOverrides: { gemini: 'client-only-command' }
}
const remoteSettings = projectAgentLaunchSettings({
  disabledTuiAgents: ['codex'],
  agentCmdOverrides: { gemini: 'server-tool' }
})
const terminal = vi.fn()

function publishHost(overrides: Partial<RuntimeHostStatusSnapshot> = {}) {
  const snapshot: RuntimeHostStatusSnapshot = {
    environmentId: 'build',
    pairingRevision: 7,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport: 'ready',
    status: {
      runtimeId: 'build-runtime',
      graphStatus: 'ready',
      rendererGraphEpoch: 0,
      authoritativeWindowId: null,
      liveTabCount: 0,
      liveLeafCount: 0,
      capabilities: []
    },
    ...overrides
  }
  useAppStore.setState({
    runtimeStatusByEnvironmentId: new Map([
      ['build', runtimeEnvironmentStatusFromSnapshot(snapshot)]
    ])
  })
}

function useProjectMenu(worktreeId: string) {
  return useTabBarCreateMenuController({
    worktreeId,
    resolvedGroupId: 'test-group',
    agentDetectionTarget: useAgentDetectionTargetForWorktree(worktreeId),
    terminalOnly: false,
    mobileEmulatorEnabled: false,
    managedBrowserCreationEnabled: false,
    mobileEmulatorCreationEnabled: false,
    workspaceHasSimulatorTab: false,
    showWindowsShellMenu: false,
    projectRuntimeShellMenuMode: null,
    defaultWindowsShell: 'powershell',
    defaultWindowsPowerShellImplementation: 'auto',
    windowsTerminalCapabilities: {
      wslAvailable: false,
      wslDistros: [],
      pwshAvailable: false,
      gitBashAvailable: false,
      hostPlatform: null,
      isLoading: false
    },
    onNewTerminalTab: terminal,
    onNewBrowserTab: vi.fn()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  inventory.server = ['gemini', 'codex']
  vi.mocked(readHostAgentLaunchSettings).mockReset().mockResolvedValue(remoteSettings)
  vi.mocked(launchAgentInNewTab).mockReturnValue({
    surface: { kind: 'host-published' },
    startupPlan: {
      agent: 'gemini',
      launchCommand: 'gemini',
      expectedProcess: 'gemini',
      followupPrompt: null,
      launchConfig: { agentArgs: '', agentEnv: {} }
    },
    pasteDraftAfterLaunch: false
  })
  setLocalRuntimeCapabilitiesForTests([])
  replaceRuntimeEnvironmentRevisions([{ id: 'build', createdAt: 1, pairingRevision: 7 }])
  const local = makeWorktree({
    id: 'local::/test/local',
    repoId: 'local',
    hostId: 'local',
    path: '/test/local'
  })
  useAppStore.setState({
    settings: localSettings,
    activeWorktreeId: worktree.id,
    repos: [
      { ...TEST_REPO, executionHostId: 'runtime:build' },
      { ...TEST_REPO, id: 'local' }
    ],
    worktreesByRepo: { [TEST_REPO.id]: [worktree], local: [local] },
    openSettingsTarget: vi.fn(),
    openSettingsPage: vi.fn()
  })
  publishHost()
})
afterEach(() => {
  cleanup()
  replaceRuntimeEnvironmentRevisions([])
  setLocalRuntimeCapabilitiesForTests(null)
  useAppStore.setState(initial, true)
})

it('shares only host-enabled actions between the static menu and search and launches on their worktree', async () => {
  const menu = renderHook(() => useProjectMenu(worktree.id))
  expect(readHostAgentLaunchSettings).not.toHaveBeenCalled()
  await act(async () => menu.result.current.setNewTabMenuOpen(true))
  expect(readHostAgentLaunchSettings).toHaveBeenCalledWith(
    { environmentId: 'build', pairingRevision: 7 },
    expect.any(AbortSignal)
  )
  const { agentMenu, agentLaunchOptions, launchAgentRow, launchAgentFromNewTabEntry } =
    menu.result.current
  expect(agentLaunchOptions.map(({ agent }) => agent)).toEqual(['gemini'])
  expect(findMatchingTabAgentLaunchOptions('client-only-command', agentLaunchOptions)).toEqual([])
  const [match] = findMatchingTabAgentLaunchOptions('server-tool', agentLaunchOptions)
  expect(match).toMatchObject({ agent: 'gemini' })
  const view = render(<ProjectedAgentMenuItems model={agentMenu} runLaunch={launchAgentRow} />)
  expect(view.queryByText('Codex')).toBeNull()
  fireEvent.click(view.getByTitle(/Gemini/))
  launchAgentFromNewTabEntry(match)
  const launches = vi.mocked(launchAgentInNewTab).mock.calls
  expect(launches).toHaveLength(2)
  for (const [request] of launches) {
    expect(request).toMatchObject({
      agent: 'gemini',
      selectedExecutionHostId: 'runtime:build',
      worktreeId: worktree.id,
      groupId: 'test-group'
    })
  }
})

it('discards a late settings response after switching to a local workspace', async () => {
  const pending = Promise.withResolvers<typeof remoteSettings>()
  vi.mocked(readHostAgentLaunchSettings).mockReturnValue(pending.promise)
  const menu = renderHook(({ id }) => useProjectMenu(id), { initialProps: { id: worktree.id } })
  act(() => menu.result.current.setNewTabMenuOpen(true))
  expect(menu.result.current.agentMenu.state).toBe('loading')
  menu.rerender({ id: 'local::/test/local' })
  expect(menu.result.current.agentLaunchOptions.map(({ agent }) => agent)).toEqual(['codex'])
  await act(async () => pending.resolve(remoteSettings))
  expect(menu.result.current.agentLaunchOptions.map(({ row }) => row)).toMatchObject([
    { agent: 'codex', executionHostId: 'local' }
  ])
  menu.result.current.launchAgentFromNewTabEntry(menu.result.current.agentLaunchOptions[0])
  expect(launchAgentInNewTab).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'codex',
      selectedExecutionHostId: 'local',
      worktreeId: 'local::/test/local'
    })
  )
})

it('rejects clicks and search picks captured before the same worktree changed host', async () => {
  const menu = renderHook(() => useProjectMenu(worktree.id))
  await act(async () => menu.result.current.setNewTabMenuOpen(true))
  const previous = menu.result.current
  const oldOption = previous.agentLaunchOptions[0]
  expect(oldOption.row).toMatchObject({ agent: 'gemini', executionHostId: 'runtime:build' })
  act(() =>
    useAppStore.setState({
      repos: [TEST_REPO],
      worktreesByRepo: { [TEST_REPO.id]: [{ ...worktree, hostId: 'local' }] }
    })
  )
  const current = menu.result.current
  const localOption = current.agentLaunchOptions[0]
  expect(localOption.row).toMatchObject({ agent: 'codex', executionHostId: 'local' })
  previous.launchAgentRow(oldOption.row!)
  current.launchAgentFromNewTabEntry(oldOption)
  expect(launchAgentInNewTab).not.toHaveBeenCalled()
  current.launchAgentFromNewTabEntry(localOption)
  expect(launchAgentInNewTab).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      worktreeId: worktree.id,
      selectedExecutionHostId: 'local',
      agent: 'codex'
    })
  )
})

it.each(['loading', 'unsupported', 'read-failed', 'empty'])(
  'keeps settings on the paired host and a normal terminal when host settings are %s',
  async (outcome) => {
    const readSettings = vi.mocked(readHostAgentLaunchSettings)
    if (outcome === 'loading') readSettings.mockReturnValue(new Promise(() => {}))
    if (outcome === 'unsupported') readSettings.mockResolvedValue(null)
    if (outcome === 'read-failed') readSettings.mockRejectedValue(new Error('read failed'))
    if (outcome === 'empty') inventory.server = []
    const menu = renderHook(() => useProjectMenu(worktree.id))
    await act(async () => menu.result.current.setNewTabMenuOpen(true))
    if (outcome === 'unsupported' || outcome === 'read-failed') {
      expect(menu.result.current.agentMenu).toMatchObject({
        state: 'settled',
        rows: [],
        emptyReason: 'settings-unavailable'
      })
    } else {
      expect(menu.result.current.agentMenu.state).toBe(
        outcome === 'loading' ? 'loading' : 'settled'
      )
    }
    expect(menu.result.current.agentLaunchOptions).toEqual([])
    const view = render(
      <ProjectedAgentMenuItems
        model={menu.result.current.agentMenu}
        runLaunch={menu.result.current.launchAgentRow}
      />
    )
    fireEvent.click(view.getByRole('button', { name: /^Agent settings/i }))
    expect(useAppStore.getState().openSettingsTarget).toHaveBeenCalledWith({
      pane: 'agents',
      repoId: null,
      hostScope: { kind: 'environment', environmentId: 'build' }
    })
    const plainTerminal = menu.result.current.createMenuOptions.find(
      ({ kind }) => kind === 'new-terminal'
    )
    expect(plainTerminal).toBeDefined()
    menu.result.current.handleSelectCreateMenuOption(plainTerminal!)
    expect(terminal).toHaveBeenCalledOnce()
  }
)

it('permits the paired settings request only in the matching web development context', async () => {
  const menu = renderHook(() => useProjectMenu(worktree.id))
  await act(async () => menu.result.current.setNewTabMenuOpen(true))
  const view = render(
    <ProjectedAgentMenuItems
      model={menu.result.current.agentMenu}
      runLaunch={menu.result.current.launchAgentRow}
    />
  )
  fireEvent.click(view.getByRole('button', { name: /^Agent settings/i }))
  const [requested] = vi.mocked(useAppStore.getState().openSettingsTarget).mock.calls[0]
  const catalog = {
    repos: [],
    projects: [],
    sections: buildSettingsNavigationMetadata({
      isMac: false,
      isWindows: true,
      isWebClient: true,
      repos: []
    })
  }
  const scope = {
    kind: 'global',
    entry: 'development',
    contextKey: 'test',
    environmentId: 'build'
  } as const
  expect(resolvePlatformSettingsTarget(scope, catalog, requested)?.target.hostScope).toEqual({
    kind: 'environment',
    environmentId: 'build'
  })
  expect(
    resolvePlatformSettingsTarget({ ...scope, environmentId: 'another' }, catalog, requested)
  ).toBeNull()
})

it('opens local project settings explicitly and preserves the shared menu default', async () => {
  const menu = renderHook(() => useProjectMenu('local::/test/local'))
  await act(async () => menu.result.current.setNewTabMenuOpen(true))
  const view = render(
    <ProjectedAgentMenuItems
      model={menu.result.current.agentMenu}
      runLaunch={menu.result.current.launchAgentRow}
    />
  )
  const open = vi.mocked(useAppStore.getState().openSettingsTarget)
  fireEvent.click(view.getByRole('button', { name: /^Agent settings/i }))
  expect(open).toHaveBeenLastCalledWith({
    pane: 'agents',
    repoId: null,
    hostScope: { kind: 'local' }
  })
  view.rerender(
    <QuickLaunchAgentMenuItems
      worktreeId={worktree.id}
      groupId="test-group"
      onFocusTerminal={vi.fn()}
    />
  )
  fireEvent.click(view.getByRole('button', { name: /^Agent settings/i }))
  expect(open).toHaveBeenLastCalledWith({ pane: 'agents', repoId: null })
})

it('does not open settings until an unrestored worktree has an owner', async () => {
  const menu = renderHook(() => useProjectMenu('local::/test/unrestored'))
  await act(async () => menu.result.current.setNewTabMenuOpen(true))
  const view = render(
    <ProjectedAgentMenuItems
      model={menu.result.current.agentMenu}
      runLaunch={menu.result.current.launchAgentRow}
    />
  )
  const settings = view.getByRole('button', { name: /^Agent settings/i })
  expect(settings).toHaveProperty('disabled', true)
  fireEvent.click(settings)
  expect(useAppStore.getState().openSettingsTarget).not.toHaveBeenCalled()
  expect(useAppStore.getState().openSettingsPage).not.toHaveBeenCalled()
})

it('withdraws cached actions on disconnect and only restores them after the reconnected host answers', async () => {
  const menu = renderHook(() => useProjectMenu(worktree.id))
  await act(async () => menu.result.current.setNewTabMenuOpen(true))
  expect(menu.result.current.agentLaunchOptions).toHaveLength(1)
  act(() => publishHost({ transport: 'disconnected', verification: 'unavailable' }))
  expect(menu.result.current.agentMenu).toMatchObject({
    state: 'settled',
    rows: [],
    emptyReason: 'host-unavailable'
  })
  act(() => publishHost({ transport: 'ready', verification: 'unavailable' }))
  expect(menu.result.current.agentMenu).toMatchObject({
    state: 'settled',
    rows: [],
    emptyReason: 'host-unverified'
  })
  act(() => publishHost({ transport: 'connecting', verification: 'checking' }))
  expect(menu.result.current.agentMenu.state).toBe('loading')
  vi.mocked(readHostAgentLaunchSettings).mockResolvedValue(
    projectAgentLaunchSettings({ disabledTuiAgents: ['codex', 'gemini'] })
  )
  await act(async () => publishHost())
  expect(readHostAgentLaunchSettings).toHaveBeenCalledTimes(2)
  expect(menu.result.current.agentMenu).toMatchObject({
    state: 'settled',
    rows: [],
    detection: { detectedIds: ['gemini', 'codex'] }
  })
})

it('waits for direct SSH restoration and removes launch actions on a published authentication failure', () => {
  const targetId = 'test-ssh'
  useAppStore.setState({
    repos: [{ ...TEST_REPO, connectionId: targetId }],
    worktreesByRepo: { [TEST_REPO.id]: [{ ...worktree, hostId: 'ssh:test-ssh' }] },
    sshConnectionStates: new Map(),
    terminalStartupRestorationReady: false
  })
  const menu = renderHook(() => useProjectMenu(worktree.id))
  act(() => menu.result.current.setNewTabMenuOpen(true))
  expect(menu.result.current.agentMenu.state).toBe('loading')
  function publishSsh(status: SshConnectionStatus) {
    act(() =>
      useAppStore.setState({
        sshConnectionStates: new Map([
          [targetId, { targetId, status, error: null, reconnectAttempt: 0 }]
        ])
      })
    )
  }
  publishSsh('auth-failed')
  expect(menu.result.current.agentMenu).toMatchObject({
    state: 'settled',
    rows: [],
    emptyReason: 'host-unavailable'
  })
  publishSsh('reconnecting')
  expect(menu.result.current.agentMenu.state).toBe('loading')
  publishSsh('connected')
  expect(menu.result.current.agentLaunchOptions.map(({ row }) => row)).toMatchObject([
    { agent: 'codex', executionHostId: 'ssh:test-ssh' }
  ])
  expect(readHostAgentLaunchSettings).not.toHaveBeenCalled()
})
