// Real timers, WebSockets, production mobile client and desktop v2 session. The device,
// terminal receiver and OS lifecycle events belong only to this loopback fixture.
// ORCA_MOBILE_LIVE_REPRO=1 runs the short case; ORCA_MOBILE_LIVE_REPRO_FULL=1 also runs
// the real slow-retry case, which takes about eight minutes.
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { terminalInputSend } from '../terminal/mobile-terminal-operations'
import {
  buildTerminalSendParams,
  TERMINAL_INPUT_SEND_OPTIONS
} from '../terminal/terminal-send-request'
import { subscribeConnectionRevivalTriggers } from './connection-revival-triggers'
import { connect, type RpcClient } from './rpc-client'
import {
  fixtureTerminal,
  fixtureToken,
  RecoveryTestHost
} from './rpc-client-live-recovery.test-fixture'
import { RPC_RECONNECT_ATTEMPT_LIMIT } from './rpc-client-reconnect-schedule'

const osEvents = new EventEmitter()
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (event: string, listener: (state: string) => void) => {
      osEvents.on(event, listener)
      return { remove: () => osEvents.off(event, listener) }
    }
  }
}))
vi.mock('expo-network', () => ({
  getNetworkStateAsync: async () => ({ type: 'WIFI', isConnected: true }),
  addNetworkStateListener: (listener: (state: { type: string; isConnected: boolean }) => void) => {
    osEvents.on('network', listener)
    return { remove: () => osEvents.off('network', listener) }
  }
}))

const RUN_FULL = process.env.ORCA_MOBILE_LIVE_REPRO_FULL === '1'
const RUN_LIVE = process.env.ORCA_MOBILE_LIVE_REPRO === '1' || RUN_FULL
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(label: string, timeoutMs: number, check: () => boolean): Promise<number> {
  const start = performance.now()
  while (performance.now() - start < timeoutMs) {
    if (check()) return performance.now() - start
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function sendInput(client: RpcClient, text: string) {
  const response = await terminalInputSend.request(
    client,
    buildTerminalSendParams({
      terminal: fixtureTerminal,
      text,
      enter: false,
      deviceToken: fixtureToken
    }),
    TERMINAL_INPUT_SEND_OPTIONS
  )
  return terminalInputSend.interpret(response)
}

describe.runIf(RUN_LIVE)('live foreground recovery (issue #5049)', () => {
  let host: RecoveryTestHost
  let client: RpcClient | undefined
  let unsubscribe: (() => void) | undefined

  beforeEach(() => {
    host = new RecoveryTestHost()
    client = undefined
    unsubscribe = undefined
  })

  afterEach(async () => {
    unsubscribe?.()
    client?.close()
    await host.stop()
  })

  it(
    'preserves the terminal on resume and delivers one new input after a half-open link heals',
    {
      timeout: 60_000
    },
    async () => {
      const port = await host.listen()
      const c = connect(`ws://127.0.0.1:${port}`, fixtureToken, host.publicKeyB64)
      client = c
      unsubscribe = subscribeConnectionRevivalTriggers((reason) => c.notifyForeground(reason))
      await waitFor('initial authentication', 10_000, () => c.getState() === 'connected')
      expect(await sendInput(c, 'before-background')).toBe(true)

      const probesBeforeResume = host.statusRequests
      osEvents.emit('change', 'background')
      osEvents.emit('change', 'active')
      await waitFor(
        'healthy foreground probe',
        3_000,
        () => host.statusRequests > probesBeforeResume
      )
      expect(await sendInput(c, 'after-healthy-resume')).toBe(true)
      expect(host.authenticatedDevices).toEqual(['recovery-test-device'])

      osEvents.emit('change', 'background')
      host.dropTraffic = true
      osEvents.emit('network', { type: 'NONE', isConnected: false })
      osEvents.emit('change', 'active')
      const detectMs = await waitFor(
        'half-open detection',
        32_000,
        () => c.getState() !== 'connected'
      )
      expect(detectMs).toBeLessThan(30_000)
      await expect(sendInput(c, 'while-disconnected')).rejects.toThrow(
        'Not connected: terminal.send'
      )

      host.dropTraffic = false
      const networkRestoredAt = performance.now()
      osEvents.emit('network', { type: 'WIFI', isConnected: true })
      await waitFor('reauthentication after recovery', 15_000, () => c.getState() === 'connected')
      expect(await sendInput(c, 'after-reconnect')).toBe(true)
      const restoreToInputAckMs = performance.now() - networkRestoredAt
      // The reply to this round trip fences any writes already in flight on the ordered socket.
      expect((await c.sendRequest('status.get')).ok).toBe(true)
      expect(host.authenticatedDevices).toEqual(['recovery-test-device', 'recovery-test-device'])
      expect(host.inputs).toEqual(
        ['before-background', 'after-healthy-resume', 'after-reconnect'].map((text) => ({
          terminal: fixtureTerminal,
          text
        }))
      )
      console.info('[recovery-test] original terminal accepted the post-reconnect input', {
        halfOpenDetectionMs: Math.round(detectMs),
        restoreToInputAckMs: Math.round(restoreToInputAckMs),
        postRecoveryReceipts: host.inputs.filter((input) => input.text === 'after-reconnect').length
      })
    }
  )

  it.runIf(RUN_FULL)(
    'recovers on the slow retry cadence without a foreground nudge',
    {
      timeout: 600_000
    },
    async () => {
      const port = await host.listen()
      const c = connect(`ws://127.0.0.1:${port}`, fixtureToken, host.publicKeyB64)
      client = c
      await waitFor('initial authentication', 10_000, () => c.getState() === 'connected')

      let dialAtLimit = false
      let failedDialAtLimit: number | undefined
      let slowRetryMs: number | undefined
      unsubscribe = c.onStateChange((state) => {
        if (state === 'connecting' && c.getReconnectAttempt() === RPC_RECONNECT_ATTEMPT_LIMIT) {
          dialAtLimit = true
          if (failedDialAtLimit !== undefined && slowRetryMs === undefined) {
            slowRetryMs = performance.now() - failedDialAtLimit
          }
        } else if (state === 'reconnecting' && dialAtLimit && failedDialAtLimit === undefined) {
          failedDialAtLimit = performance.now()
        }
      })
      await host.stop()
      // The attempt counter reaches its limit while the last normal dial is still scheduled.
      // Wait until that dial has failed so only the 90-second slow retry can reopen the session.
      await waitFor('last normal retry to fail', 480_000, () => failedDialAtLimit !== undefined)
      await host.listen(port)
      await waitFor('automatic slow retry', 105_000, () => c.getState() === 'connected')
      // Distinguish the 90-second slow retry from another 60-second normal backoff.
      expect(slowRetryMs).toBeGreaterThan(75_000)
      expect(c.getReconnectAttempt()).toBe(0)
      expect((await c.sendRequest('status.get')).ok).toBe(true)
    }
  )
})
