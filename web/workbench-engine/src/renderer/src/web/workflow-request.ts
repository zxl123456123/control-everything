import { z } from 'zod'
import { contextFetch, remoteContext } from './remote-context'

const credentials = z.object({ csrf_token: z.string().min(1) })
const readHeaders = { 'X-Session-Client': 'panel' }

export async function postWorkflow(path: string, body: object, timeoutMs = 15000,
  ticket?: string, lifetime?: AbortSignal): Promise<Response> {
  if (remoteContext()) throw new Error('远程连接仅可查看流水线。')
  const auth = await contextFetch('/api/bootstrap', {
    credentials: 'same-origin', headers: readHeaders, signal: lifetime ? AbortSignal.any([lifetime, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
  })
  if (!auth.ok) throw new Error('无法获取本机操作凭据，请重试。')
  const { csrf_token } = credentials.parse(await auth.json())
  lifetime?.throwIfAborted()
  if (remoteContext()) throw new Error('远程连接仅可查看流水线。')
  return contextFetch(path, {
    method: 'POST', credentials: 'same-origin',
    signal: lifetime ? AbortSignal.any([lifetime, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    headers: { ...readHeaders, ...(ticket ? { 'X-CE-Decision-Session': ticket } : {}), 'Content-Type': 'application/json', 'X-Session-CSRF': csrf_token },
    body: JSON.stringify(body)
  })
}
