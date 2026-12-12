import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY,
  type AgentChatHandoffParams,
  type AgentChatHandoffState
} from '../../../../shared/agent-chat-handoff'
import type { RuntimeClientTarget } from '../../../../shared/runtime-client-target'
import { callStructuredAgentSession } from '@/runtime/structured-agent-session-client'
import {
  structuredAgentSessionHostKey,
  useStructuredAgentSessionHostCapabilityState
} from '@/runtime/structured-agent-session-host-capability'
import { subscribeRuntimeHostContactRegained } from '@/runtime/runtime-host-contact-regained'
import { getRuntimeEnvironmentRevision } from '@/runtime/runtime-environment-revision'
import { RuntimeRpcCallError } from '@/runtime/runtime-rpc-result'
import { createStructuredAgentSessionOperationId } from '../../../../shared/structured-agent-session-mutation'
import { readAgentSessionErrorRefusal } from '../../../../shared/agent-session-write-failure'

// A missing acknowledgement must replay the original operation, including its original fence.
// The host stores accepted operations; only an outstanding browser request needs this slot.
function readOutstanding(key: string): AgentChatHandoffParams | null {
  const raw = sessionStorage.getItem(key)
  if (!raw) return null
  try {
    const request: AgentChatHandoffParams = JSON.parse(raw)
    return typeof request?.operationId === 'string' &&
      typeof request.text === 'string' &&
      typeof request.targetAgent === 'string' &&
      typeof request.expectedRuntimeFence === 'number'
      ? request
      : null
  } catch {
    return null
  }
}

export function useNativeChatHandoff(
  target: RuntimeClientTarget,
  sessionId: string,
  visible: boolean
) {
  const capability = useStructuredAgentSessionHostCapabilityState(
    target,
    AGENT_CHAT_HANDOFF_RUNTIME_CAPABILITY
  )
  const key = JSON.stringify([
    'native-chat-handoff',
    structuredAgentSessionHostKey(target),
    target.kind === 'environment' ? getRuntimeEnvironmentRevision(target.environmentId) : null,
    sessionId
  ])
  const [outstanding, setOutstanding] = useState(() => readOutstanding(key))
  const [receipt, setReceipt] = useState<AgentChatHandoffState | null>(null)
  const [error, setError] = useState('')
  const [writing, setWriting] = useState(false)
  const writingRef = useRef(false)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const readFlight = useRef<Promise<void> | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      sequence.current++
    }
  }, [])

  const adopt = useCallback(
    (answer: AgentChatHandoffState) => {
      setReceipt(answer)
      setError('')
      if (answer.state !== 'none' && readOutstanding(key)?.operationId === answer.operationId) {
        sessionStorage.removeItem(key)
        setOutstanding(null)
      }
    },
    [key]
  )

  const refresh = useCallback(async () => {
    if (capability !== 'supported' || !visible || writingRef.current) return
    if (readFlight.current) return readFlight.current
    const read = ++sequence.current
    const flight = callStructuredAgentSession<AgentChatHandoffState>(
      target,
      'agentSession.handoffState',
      { sessionId }
    )
      .then((answer) => {
        if (mounted.current && read === sequence.current) adopt(answer)
      })
      .catch((cause: unknown) => {
        if (mounted.current && read === sequence.current) setError(String(cause))
      })
    readFlight.current = flight
    await flight
    if (readFlight.current === flight) readFlight.current = null
  }, [adopt, capability, sessionId, target, visible])
  useEffect(() => {
    void refresh()
    const cleanup =
      target.kind === 'environment' && visible
        ? subscribeRuntimeHostContactRegained(target.environmentId, () => {
            void refresh()
          })
        : undefined
    return () => {
      sequence.current++
      readFlight.current = null
      cleanup?.()
    }
  }, [refresh, target, visible])
  const observing = visible && (receipt?.state === 'waiting' || outstanding !== null)
  useEffect(() => {
    if (!observing) return
    // The status RPC is read-only. The host owns dispatch independently of this visible pane.
    let cancelled = false
    let timer: number
    const observe = async () => {
      await refresh()
      if (!cancelled) timer = window.setTimeout(observe, 4000)
    }
    timer = window.setTimeout(observe, 4000)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [observing, refresh])

  const send = async (targetAgent: string, text: string, fence: number): Promise<boolean> => {
    if (!visible || capability !== 'supported' || writingRef.current) return false
    const previous = readOutstanding(key)
    if (previous && (previous.text !== text || previous.targetAgent !== targetAgent)) return false
    const request: AgentChatHandoffParams = previous ?? {
      sessionId,
      operationId: createStructuredAgentSessionOperationId(() => crypto.randomUUID()),
      targetAgent,
      text,
      expectedRuntimeFence: fence
    }
    sessionStorage.setItem(key, JSON.stringify(request))
    setOutstanding(request)
    writingRef.current = true
    setWriting(true)
    sequence.current++
    try {
      const answer = await callStructuredAgentSession<AgentChatHandoffState>(
        target,
        'agentSession.handoff',
        request
      )
      if (mounted.current) adopt(answer)
      return (
        answer.state !== 'none' &&
        answer.operationId === request.operationId &&
        answer.state !== 'failed'
      )
    } catch (cause) {
      // A typed admission refusal is conclusive. Transport failures need the host's receipt.
      const code =
        readAgentSessionErrorRefusal(cause)?.code ??
        (cause instanceof RuntimeRpcCallError ? cause.code : null)
      const declined =
        code !== null &&
        [
          'invalid_params',
          'forbidden',
          'permission_denied',
          'agent_session_checkpoint_stale',
          'agent_session_operation_conflict',
          'agent_session_operation_expired',
          'agent_session_operation_invalid',
          'agent_session_identity_required'
        ].includes(code)
      if (declined && readOutstanding(key)?.operationId === request.operationId) {
        sessionStorage.removeItem(key)
        if (mounted.current) setOutstanding(null)
      }
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
      if (code === 'agent_session_operation_conflict' && mounted.current) {
        writingRef.current = false
        void refresh()
      }
      return false
    } finally {
      writingRef.current = false
      if (mounted.current) setWriting(false)
    }
  }
  return { capability, receipt, outstanding, writing, error, send, refresh }
}
