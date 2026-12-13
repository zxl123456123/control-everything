// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeAutomation } from './automations-page-fixtures'
import type { AutomationHostCatalogEntry } from './automation-host-catalog-types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationRun } from '../../../../shared/automations-types'
import { AutomationRunDetailsPage } from './AutomationRunDetailsPage'
import type { AutomationRunViewState } from './automation-run-view-state'

// These fixtures exercise markdown without rendering diagrams.
const boundaryMocks = vi.hoisted(() => ({
  mermaid: vi.fn(() => {
    throw new Error('These fixtures must not render Mermaid diagrams')
  })
}))

vi.mock('@/components/sidebar/CommentMermaidBlock', () => ({ default: boundaryMocks.mermaid }))

const run: AutomationRun = {
  id: 'run-1',
  automationId: 'automation-1',
  title: 'Run 1',
  scheduledFor: 1,
  status: 'skipped_precheck',
  trigger: 'scheduled',
  workspaceId: 'wt-1',
  sessionKind: 'terminal',
  chatSessionId: null,
  terminalSessionId: null,
  terminalPaneKey: null,
  terminalPtyId: null,
  outputSnapshot: null,
  precheckResult: null,
  usage: null,
  error: 'Precheck exited with code 1.',
  startedAt: 1,
  dispatchedAt: null,
  createdAt: 1
}

function renderPage(viewState: AutomationRunViewState): void {
  render(
    <AutomationRunDetailsPage
      automation={null}
      run={run}
      relativeNow={1}
      workspaceDisplay={null}
      viewState={viewState}
      canRerun={false}
      isRerunPending={false}
      onRerun={() => {}}
      onOpenWorkspace={() => {}}
      onBack={() => {}}
    />
  )
}

describe('AutomationRunDetailsPage', () => {
  it('preserves the reason with a saved snapshot and gates rerun on live host availability', () => {
    const onRerun = vi.fn()
    const onRecover = vi.fn()
    const props = {
      automation: makeAutomation({ id: run.automationId }), relativeNow: 1, workspaceDisplay: null, viewState: null,
      canRerun: true, isRerunPending: false, onRerun, onRecover, onBack: vi.fn(), onOpenWorkspace: vi.fn(),
      run: { ...run, error: 'Host refused connection', status: 'skipped_needs_interactive_auth' as const,
        outputSnapshot: { format: 'plain_text' as const, content: 'Saved lines', truncated: false, capturedAt: 3 } }
    }
    const page = render(<AutomationRunDetailsPage {...props}
      host={{ authorityHealth: 'fresh', executionHealth: 'disconnected', querySupport: 'scoped' } as AutomationHostCatalogEntry}
      availability={{ canRunNow: false, reason: 'ssh-auth-needed', message: 'Connect' }} />)
    expect(screen.getByText('Host refused connection')).toBeInTheDocument()
    expect(screen.getByText('Saved lines')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run current rule again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(onRecover).toHaveBeenCalledWith('reconnect')
    page.rerender(<AutomationRunDetailsPage {...props} availability={{ canRunNow: true, message: null, reason: 'available' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Run current rule again' }))
    expect(onRerun).toHaveBeenCalledOnce()
    page.rerender(<AutomationRunDetailsPage {...props} run={{ ...props.run, status: 'completed', error: null }}
      availability={{ canRunNow: true, message: null, reason: 'available' }} />)
    expect(screen.queryByRole('button', { name: 'Run current rule again' })).toBeNull()
  })
  afterEach(() => {
    cleanup()
    try {
      expect(boundaryMocks.mermaid).not.toHaveBeenCalled()
    } finally {
      boundaryMocks.mermaid.mockClear()
    }
  })

  it('shows the open action when it can open something', () => {
    renderPage({
      availability: 'terminal',
      actionLabel: 'View run',
      statusLabel: 'Run is open',
      canOpen: true
    })
    expect(screen.getByRole('button', { name: 'View run' })).toBeEnabled()
  })

  it('hides the open action when there is nothing to open', () => {
    renderPage({
      availability: 'metadata',
      actionLabel: 'View run',
      statusLabel: 'Workspace no longer available',
      canOpen: false
    })
    expect(screen.queryByRole('button', { name: 'View run' })).not.toBeInTheDocument()
    expect(screen.getByText('Precheck exited with code 1.')).toBeInTheDocument()
  })
})
