import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { probeWorkspacePortPage } from './workspace-port-page-probe'

const ICON = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
const servers: http.Server[] = []

async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP test server')
  }
  return address.port
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))
  )
})

describe('probeWorkspacePortPage', () => {
  it('reads the title and linked icon of a page a dev server serves', async () => {
    const port = await serve((request, response) => {
      if (request.url === '/assets/icon.svg') {
        response.writeHead(200, { 'content-type': 'image/svg+xml' }).end(ICON)
        return
      }
      response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(
          '<html><head><title>\n  Vite &amp; React </title><link rel="shortcut icon" href="/assets/icon.svg"></head></html>'
        )
    })

    await expect(
      probeWorkspacePortPage({ host: 'localhost', port, protocol: 'http' })
    ).resolves.toEqual({
      kind: 'page',
      title: 'Vite & React',
      faviconDataUrl: `data:image/svg+xml;base64,${ICON.toString('base64')}`
    })
  })

  it('follows a same-origin redirect to the page', async () => {
    const port = await serve((request, response) => {
      if (request.url === '/') {
        response.writeHead(302, { location: '/login' }).end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Sign in</title>')
    })

    await expect(
      probeWorkspacePortPage({ host: '127.0.0.1', port, protocol: 'http' })
    ).resolves.toMatchObject({ kind: 'page', title: 'Sign in', faviconDataUrl: null })
  })

  it('leaves out APIs and error pages', async () => {
    const api = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
    const notFound = await serve((_request, response) => {
      response.writeHead(404, { 'content-type': 'text/html' }).end('Cannot GET /')
    })

    for (const port of [api, notFound]) {
      await expect(
        probeWorkspacePortPage({ host: 'localhost', port, protocol: 'http' })
      ).resolves.toEqual({ kind: 'not-page' })
    }
  })

  it('evaluates the final response policies against the actual embedding origin', async () => {
    const studio = 'http://localhost:2050'
    let headers: http.OutgoingHttpHeaders = {}
    const port = await serve((request, response) => {
      if (request.url === '/') {
        response.writeHead(302, { location: '/page', 'x-frame-options': 'deny' }).end()
      } else {
        response
          .writeHead(200, { 'content-type': 'text/html', ...headers })
          .end('<title>Page</title>')
      }
    })
    const request = { host: 'localhost', port, protocol: 'http' } as const
    async function check(
      policy: http.OutgoingHttpHeaders,
      origin: string | undefined,
      restricted: boolean
    ) {
      headers = policy
      const result = await probeWorkspacePortPage({ ...request, embeddingOrigin: origin })
      expect(result.kind).toBe('page')
      expect('embeddingRestricted' in result).toBe(restricted)
    }
    const explicit = { 'content-security-policy': "frame-ancestors 'self' " + studio }
    await check(explicit, studio, false)
    await check(explicit, 'http://localhost:2051', true)
    await check(explicit, undefined, true)
    await check({ ...explicit, 'x-frame-options': 'deny' }, studio, false)
    await check(
      { 'content-security-policy': ['frame-ancestors http:', "frame-ancestors 'self'"] },
      studio,
      true
    )
    await check(
      { 'content-security-policy': "frame-ancestors localhost:*; frame-ancestors 'none'" },
      studio,
      false
    )
    await check({ 'content-security-policy-report-only': "frame-ancestors 'none'" }, studio, false)
    await check({ 'x-frame-options': 'SAMEORIGIN' }, studio, true)
    await check({ 'x-frame-options': 'SAMEORIGIN' }, `http://localhost:${port}`, false)
  })

  it('never reaches past loopback', async () => {
    let requested = false
    const port = await serve((_request, response) => {
      requested = true
      response.writeHead(200, { 'content-type': 'text/html' }).end('<title>x</title>')
    })

    await expect(
      probeWorkspacePortPage({ host: 'example.com', port, protocol: 'http' })
    ).resolves.toEqual({ kind: 'not-page' })
    expect(requested).toBe(false)
  })
})
