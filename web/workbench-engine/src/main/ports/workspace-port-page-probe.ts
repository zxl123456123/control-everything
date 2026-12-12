import http from 'node:http'
import https from 'node:https'
import {
  LOOPBACK_LOCALHOST_HOSTS,
  connectableLoopbackHost,
  normalizeLocalhostHostname
} from '../../shared/localhost-worktree-labels'
import type {
  WorkspacePortPageProbeRequest,
  WorkspacePortPageProbeResult
} from '../../shared/workspace-ports'

const PROBE_TIMEOUT_MS = 1500
const MAX_PAGE_BYTES = 256 * 1024
const MAX_FAVICON_BYTES = 64 * 1024
const MAX_REDIRECTS = 3
const NOT_PAGE: WorkspacePortPageProbeResult = { kind: 'not-page' }

type ProbeResponse = {
  status: number
  location: string | undefined
  contentType: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

/** GETs a loopback listener's root and reports whether it serves an HTML page, with its title and icon. */
export async function probeWorkspacePortPage(
  request: WorkspacePortPageProbeRequest
): Promise<WorkspacePortPageProbeResult> {
  const origin = loopbackOrigin(request)
  if (!origin) {
    return NOT_PAGE
  }
  let url = new URL('/', origin)
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetchLoopback(url, MAX_PAGE_BYTES)
    if (!response) {
      return NOT_PAGE
    }
    if (response.status >= 300 && response.status < 400 && response.location) {
      const next = new URL(response.location, url)
      // Why same origin only: the probe answers for this listener, not wherever it points.
      if (next.origin !== url.origin) {
        return NOT_PAGE
      }
      url = next
      continue
    }
    if (response.status < 200 || response.status >= 300) {
      return NOT_PAGE
    }
    if (!response.contentType.toLowerCase().includes('text/html')) {
      return NOT_PAGE
    }
    const html = response.body.toString('utf8')
    return {
      kind: 'page',
      ...(restrictsEmbedding(response.headers, url, request.embeddingOrigin)
        ? { embeddingRestricted: true }
        : {}),
      title: extractHtmlTitle(html),
      faviconDataUrl: await fetchFaviconDataUrl(html, url)
    }
  }
  return NOT_PAGE
}

function loopbackOrigin({ host, port, protocol }: WorkspacePortPageProbeRequest): string | null {
  const bare = normalizeLocalhostHostname(host)
  if (!LOOPBACK_LOCALHOST_HOSTS.has(bare) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null
  }
  const connectHost = connectableLoopbackHost(bare)
  const urlHost = connectHost.includes(':') ? `[${connectHost}]` : connectHost
  return `${protocol === 'https' ? 'https' : 'http'}://${urlHost}:${port}`
}

function fetchLoopback(url: URL, maxBytes: number): Promise<ProbeResponse | null> {
  return new Promise((resolve) => {
    const client = url.protocol === 'https:' ? https : http
    const request = client.get(
      url,
      {
        agent: false,
        headers: { accept: 'text/html,image/*;q=0.9,*/*;q=0.8' },
        // Why: loopback dev servers use self-signed certificates, and only a title and icon leave.
        rejectUnauthorized: false,
        timeout: PROBE_TIMEOUT_MS
      },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        const finish = (): void =>
          resolve({
            status: response.statusCode ?? 0,
            location: response.headers.location,
            contentType: response.headers['content-type'] ?? '',
            headers: response.headers,
            body: Buffer.concat(chunks)
          })
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          chunks.push(chunk)
          // A title sits near the top, so a large page is read only up to the cap.
          if (size >= maxBytes) {
            response.destroy()
            finish()
          }
        })
        response.on('end', finish)
        response.on('error', () => resolve(null))
      }
    )
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(null))
  })
}

// The preview window is top-level, so the frame has one HTTP(S) ancestor.
// Match its origin locally; the browser still enforces the service's original headers.
function allowsAncestor(source: string, page: URL, ancestor: URL): boolean {
  const value = source.toLowerCase()
  if (value === '*') return true
  if (value === "'self'") {
    return (
      page.origin === ancestor.origin ||
      (page.protocol === 'http:' &&
        ancestor.protocol === 'https:' &&
        page.hostname === ancestor.hostname &&
        page.port === ancestor.port)
    )
  }
  const schemeMatches = (scheme: string): boolean =>
    scheme === ancestor.protocol ||
    scheme === 'ws:' ||
    ((scheme === 'http:' || scheme === 'wss:') && ancestor.protocol === 'https:')
  if (value.endsWith(':')) return schemeMatches(value)

  // A frame-ancestors check compares the origin URL, whose path is always "/".
  const hostSource = /^(?:(https?|wss?):\/\/)?(\*|(?:\*\.)?[a-z0-9.-]+)(?::(\*|\d+))?\/?$/.exec(
    value
  )
  if (!hostSource) return false
  const [, scheme, host, port] = hostSource
  if (!schemeMatches(scheme ? scheme + ':' : page.protocol)) return false
  if (
    host !== '*' &&
    !(host.startsWith('*.')
      ? ancestor.hostname.endsWith(host.slice(1))
      : host === ancestor.hostname)
  )
    return false
  if (port === undefined) return ancestor.port === ''
  const ancestorPort = Number(ancestor.port || (ancestor.protocol === 'https:' ? 443 : 80))
  return port === '*' || Number(port) === ancestorPort
}

function restrictsEmbedding(
  headers: http.IncomingHttpHeaders,
  page: URL,
  embeddingOrigin?: string
): boolean {
  const ancestor =
    embeddingOrigin && URL.canParse(embeddingOrigin) ? new URL(embeddingOrigin) : null
  const knownOrigin =
    ancestor &&
    ancestor.origin === embeddingOrigin &&
    ['http:', 'https:'].includes(ancestor.protocol)
      ? ancestor
      : null
  let hasFrameAncestors = false
  for (const policy of String(headers['content-security-policy'] ?? '').split(',')) {
    for (const directive of policy.split(';')) {
      const [name, ...sources] = directive.trim().split(/\s+/)
      if (name.toLowerCase() !== 'frame-ancestors') continue
      hasFrameAncestors = true
      if (!knownOrigin || !sources.some((source) => allowsAncestor(source, page, knownOrigin)))
        return true
      // CSP ignores duplicate directives in a single policy, but enforces every policy.
      break
    }
  }
  if (hasFrameAncestors) return false
  const options = new Set(
    String(headers['x-frame-options'] ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
  )
  return (
    options.has('deny') ||
    (options.has('sameorigin') && (options.size > 1 || knownOrigin?.origin !== page.origin))
  )
}

function extractHtmlTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = match ? decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim() : ''
  return title ? title.slice(0, 120) : null
}

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X'
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10)
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : entity
    }
    return named[body.toLowerCase()] ?? entity
  })
}

function findIconHref(html: string): string | null {
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attributes = new Map<string, string>()
    for (const [, name, double, single, bare] of tag.matchAll(
      /\b(rel|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
    )) {
      attributes.set(name.toLowerCase(), double ?? single ?? bare ?? '')
    }
    const rel = attributes.get('rel')?.toLowerCase().split(/\s+/) ?? []
    const href = attributes.get('href')
    if (rel.includes('icon') && href) {
      return decodeHtmlEntities(href)
    }
  }
  return null
}

async function fetchFaviconDataUrl(html: string, pageUrl: URL): Promise<string | null> {
  const href = findIconHref(html) ?? '/favicon.ico'
  if (href.startsWith('data:image/')) {
    return href.length <= MAX_FAVICON_BYTES * 2 ? href : null
  }
  let iconUrl: URL
  try {
    iconUrl = new URL(href, pageUrl)
  } catch {
    return null
  }
  if (iconUrl.origin !== pageUrl.origin) {
    return null
  }
  const response = await fetchLoopback(iconUrl, MAX_FAVICON_BYTES + 1)
  if (
    !response ||
    response.status !== 200 ||
    response.body.length === 0 ||
    response.body.length > MAX_FAVICON_BYTES
  ) {
    return null
  }
  const contentType = response.contentType.split(';')[0].trim().toLowerCase()
  // Why the extension only for untyped bodies: SPA dev servers answer every path with index.html.
  const untyped = contentType === '' || contentType === 'application/octet-stream'
  const imageType = contentType.startsWith('image/')
    ? contentType
    : untyped && iconUrl.pathname.toLowerCase().endsWith('.ico')
      ? 'image/x-icon'
      : null
  return imageType ? `data:${imageType};base64,${response.body.toString('base64')}` : null
}
