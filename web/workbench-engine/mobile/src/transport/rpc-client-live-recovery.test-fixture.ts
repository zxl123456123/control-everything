import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import nacl from 'tweetnacl'
import { WebSocketServer } from 'ws'
import { authenticateMobileE2EE } from '../../../src/main/runtime/rpc/mobile-e2ee-auth-validation'
import { DesktopMobileE2EEV2Session } from '../../../src/main/runtime/rpc/mobile-e2ee-v2-desktop-session'
import { MOBILE_RUNTIME_CLIENT_CAPABILITY_UPDATE_METHOD } from './mobile-runtime-client-capabilities'

export const fixtureToken = 'recovery-test-device-token'
export const fixtureTerminal = 'recovery-test-terminal'

// Each socket has its own real v2 session. The device registry and the one terminal outlive a dial.
export class RecoveryTestHost {
  private readonly keys = nacl.box.keyPair()
  readonly publicKeyB64 = Buffer.from(this.keys.publicKey).toString('base64')
  private server: WebSocketServer | null = null
  readonly authenticatedDevices: string[] = []
  readonly inputs: Array<{ terminal: string; text: string }> = []
  statusRequests = 0
  dropTraffic = false

  async listen(port = 0): Promise<number> {
    const server = new WebSocketServer({ host: '127.0.0.1', port })
    this.server = server
    server.on('connection', (socket) => {
      let session: DesktopMobileE2EEV2Session | null = null
      let authenticated = false
      socket.on('message', (data, binary) => {
        if (this.dropTraffic) return
        // The exercised operations use text RPC frames throughout.
        if (binary) {
          socket.close(1003, 'Expected text RPC frame')
          return
        }
        const text = data.toString()
        if (!session) {
          session = DesktopMobileE2EEV2Session.create({
            hello: JSON.parse(text),
            serverSecretKey: this.keys.secretKey,
            expectedContext: { transport: 'direct' }
          })
          if (!session) {
            socket.close(1002, 'Invalid v2 handshake')
            return
          }
          socket.send(JSON.stringify(session.ready))
          return
        }
        const plaintext = session.openText(text)
        if (plaintext === null) {
          socket.close(1002, 'Invalid v2 message')
          return
        }
        if (!authenticated) {
          const auth = authenticateMobileE2EE({
            plaintext,
            v2Session: session,
            resolveDevice: (token) =>
              token === fixtureToken
                ? { deviceId: 'recovery-test-device', deviceToken: fixtureToken }
                : null
          })
          if (!auth.ok) {
            socket.close(4001, 'Authentication failed')
            return
          }
          authenticated = true
          this.authenticatedDevices.push(auth.device.deviceId)
          socket.send(
            session.sealText(
              JSON.stringify({
                type: 'e2ee_authenticated',
                v: 2,
                transcriptHashB64: session.transcriptHashB64
              })
            )
          )
          return
        }
        socket.send(session.sealText(JSON.stringify(this.receive(JSON.parse(plaintext)))))
      })
    })
    await once(server, 'listening')
    return (server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    if (!this.server) return
    const server = this.server
    this.server = null
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  }

  private receive(request: {
    id: string
    method: string
    params?: { terminal?: string; text?: string; client?: { id: string } }
  }) {
    const { id, method, params } = request
    switch (method) {
      case MOBILE_RUNTIME_CLIENT_CAPABILITY_UPDATE_METHOD:
        return { id, ok: true, result: {} }
      case 'status.get':
        this.statusRequests++
        return { id, ok: true, result: { up: true } }
      case 'terminal.send': {
        if (
          params?.terminal !== fixtureTerminal ||
          params.client?.id !== fixtureToken ||
          typeof params.text !== 'string'
        ) {
          return { id, ok: true, result: { send: { accepted: false } } }
        }
        this.inputs.push({ terminal: params.terminal, text: params.text })
        return { id, ok: true, result: { send: { accepted: true } } }
      }
      default:
        return {
          id,
          ok: false,
          error: { code: 'method_not_found', message: 'Unknown fixture method' }
        }
    }
  }
}
