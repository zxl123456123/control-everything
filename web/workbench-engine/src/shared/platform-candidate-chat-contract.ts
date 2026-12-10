import { z } from 'zod'

const id = z.string().min(1).max(1024)
const operationId = z.string().regex(/^\d{13}-[0-9a-f]{32}$/)
const sessionId = z.string().regex(/^(?:codex|claude)_[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12}$/)

export const CandidateChatScope = z.object({
  contractVersion: z.literal(1),
  runtimeId: id,
  environmentId: id,
  repoId: id,
  worktreeId: id,
  sessionId,
  agent: z.enum(['codex', 'claude'])
}).strict()

const create = CandidateChatScope.extend({ operationId, prompt: z.string().min(1).max(131072) })
const send = CandidateChatScope.extend({
  operationId,
  fence: z.number().int().positive().safe(),
  text: z.string().min(1).max(10000)
})
export const candidateChatMethods = {
  'platform.candidateChat.create': create,
  'platform.candidateChat.observe': CandidateChatScope,
  'platform.candidateChat.send': send,
  'platform.candidateChat.receipt': CandidateChatScope.extend({ operationId })
}
