import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { MessageSquarePlus, Plus, Send } from 'lucide-react'
import { z } from 'zod'
import { postWorkflow } from './workflow-request'

type Slot = 'A' | 'B'
type Submission = { slot: Slot; expected_version: number; text: string; client_token: string }
const receipt = z.object({
  request_id: z.string().min(1).nullable(), slot: z.enum(['A', 'B']),
  state: z.enum(['not_observed', 'sending', 'unknown', 'refused', 'input_accepted', 'turn_started'])
})
type Receipt = z.infer<typeof receipt>
type Draft = {
  binding: string
  selected: string[]
  supplement: string
  revision: number
  pending?: { body: Submission; revision: number; id?: string; missing?: boolean; versionConflict?: boolean }
  busy?: boolean
  message?: string
}
const suggestions = ['总结这版改动', '列出还没验证的地方']
const fresh = (binding: string): Draft => ({ binding, selected: [], supplement: '', revision: 0 })

// Owned by the drawer's host, above the sheet portal. Late responses and a
// reopened editor observe the same request, even while a different slot is open.
export class FeedbackDrafts {
  private drafts = new Map<string, Draft>()
  private identity = new AbortController()
  get signal() { return this.identity.signal }
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  read(key: string) { return this.drafts.get(key) }
  write(key: string, value: Draft) {
    this.drafts.set(key, value)
    this.listeners.forEach((listener) => listener())
  }
  clear() {
    this.identity.abort()
    this.identity = new AbortController()
    this.drafts.clear()
    this.listeners.forEach((listener) => listener())
  }
}

function resolveReceipt(drafts: FeedbackDrafts, key: string, body: Submission, result: Receipt): void {
  const draft = drafts.read(key)
  const pending = draft?.pending
  if (!draft || !pending || pending.body !== body || result.slot !== body.slot ||
      (pending.id && pending.id !== result.request_id)) return
  if (result.state === 'input_accepted' || result.state === 'turn_started') {
    drafts.write(key, pending.revision === draft.revision ? fresh(draft.binding)
      : { ...draft, pending: undefined, busy: false, message: '上条意见已收到。当前草稿尚未发送。' })
  } else if (result.state === 'refused') {
    drafts.write(key, { ...draft, pending: undefined, busy: false, message: '会话拒收了这条意见。可以修改后再发。' })
  } else {
    const missing = result.state === 'not_observed'
    drafts.write(key, { ...draft, busy: false, pending: { ...pending, id: result.request_id ?? undefined, missing },
      message: missing ? '暂未查到这次发送，原请求可能仍在途中。' : '意见已登记，送达待核实。' })
  }
}

export function CandidateFeedback({ path, slot, binding, version, canSend, reason, drafts, history, refresh, onUnauthorized }: {
  path: string; slot: Slot; binding: string; version: number; canSend: boolean; reason: string
  drafts: FeedbackDrafts; history: { request_id: string; slot: Slot; state: string }[]
  refresh: () => void; onUnauthorized?: () => void
}): React.JSX.Element {
  const key = path + '/' + slot
  const saved = useSyncExternalStore(drafts.subscribe, () => drafts.read(key))
  const draft = saved ?? fresh(binding)
  const pending = draft.pending
  const changed = draft.binding !== binding
  const [editing, setEditing] = useState(false)
  const [writing, setWriting] = useState(false)
  const textField = useRef<HTMLTextAreaElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const text = [...draft.selected, draft.supplement.trim()].filter(Boolean).join('\n')
  const tooLong = text.length > 10000
  useEffect(() => { if (writing) textField.current?.focus() }, [writing])
  useEffect(() => {
    if (!pending?.id || changed) return
    const match = history.find((entry) => entry.slot === slot && entry.request_id === pending.id)
    if (!match || !['input_accepted', 'turn_started', 'refused'].includes(match.state)) return
    resolveReceipt(drafts, key, pending.body, receipt.parse(match))
  }, [pending, changed, drafts, key, history, slot])
  useEffect(() => {
    if (saved && !saved.revision && !saved.pending) {
      setEditing(false)
      setWriting(false)
    }
  }, [saved])

  function edit(changes: Partial<Pick<Draft, 'selected' | 'supplement'>>) {
    drafts.write(key, { ...draft, ...changes, revision: draft.revision + 1 })
  }
  async function submit(mode: 'send' | 'check' | 'retry') {
    const current = drafts.read(key)
    if (changed || current !== saved || current?.busy) return
    if (mode === 'send' ? pending || !text || tooLong || !canSend : !pending) return
    if (mode === 'retry' && (!pending?.missing || !canSend)) return
    const body = pending?.body ?? { slot, expected_version: version, text, client_token: crypto.randomUUID() }
    const signal = drafts.signal
    const active = () => drafts.read(key)?.pending?.body === body
    drafts.write(key, { ...draft, busy: true, message: '', pending: pending ?? { body, revision: draft.revision } })
    try {
      if (mode !== 'check') {
        const sent = await postWorkflow(path + '/feedback', body, 45000, undefined, signal).catch(() => null)
        if (!active()) return
        if (sent?.status === 403 || sent?.status === 401) { drafts.clear(); onUnauthorized?.(); return }
        if (mode === 'retry' && sent?.status === 409 && body.expected_version !== version && pending) {
          drafts.write(key, { ...drafts.read(key)!, pending: { ...pending, versionConflict: true, missing: false } })
        }
        if (sent && sent.status >= 400 && sent.status < 500 && sent.status !== 408 && mode === 'send') {
          drafts.write(key, { ...drafts.read(key)!, busy: false, pending: undefined, message: '发送未受理，请核对方案与会话后再试。' })
          return
        }
      }
      // Never infer this click's receipt from the latest message or its text.
      const response = await postWorkflow(path + '/feedback/status', body, 15000, undefined, signal)
      if (!active()) return
      if (response.status === 403 || response.status === 401) { drafts.clear(); onUnauthorized?.(); return }
      if (!response.ok) throw new Error()
      const result = receipt.parse(await response.json())
      if (result.slot !== slot || (result.state === 'not_observed') !== !result.request_id ||
          (pending?.id && result.request_id !== pending.id)) throw new Error()
      if (result.state === 'not_observed' && active() && drafts.read(key)?.pending?.versionConflict) {
        drafts.write(key, { ...drafts.read(key)!, busy: false, pending: undefined,
          message: '方案选择已变化，原发送未受理且未查到记录。请核对当前草稿后另发。' })
        return
      }
      resolveReceipt(drafts, key, body, result)
    } catch {
      if (active()) drafts.write(key, { ...drafts.read(key)!, busy: false, message: '暂时无法确认送达，请核对发送结果。' })
    } finally {
      refresh()
    }
  }
  if (changed) return <div className="candidate-feedback">
    <p role="status">该方案的会话或工作树已变更，原草稿不会转发。</p>
    <button type="button" className="platform-workflow-quiet-button" onClick={() => drafts.write(key, fresh(binding))}>
      放弃旧稿，重新填写
    </button>
  </div>
  const expanded = editing || Boolean(pending || draft.message)
  if (!expanded) return <button type="button" ref={editButton} className="platform-workflow-primary-button workflow-inline"
    onClick={() => setEditing(true)}><MessageSquarePlus size={16} />{draft.revision ? '继续编辑意见' : '提意见'}</button>
  return <section aria-label={'给方案 ' + slot + ' 提意见'} className="candidate-feedback">
    <div className="workflow-row"><h4>给 {slot} 提意见</h4><span className="workflow-muted">可多选</span></div>
    <div className="workflow-choices">
      {suggestions.map((label) => {
        const checked = draft.selected.includes(label)
        return <label key={label}>
          <input type="checkbox" checked={checked}
            onChange={() => edit({ selected: suggestions.filter((entry) =>
              entry === label ? !checked : draft.selected.includes(entry)) })} />{label}
        </label>
      })}
    </div>
    {writing || draft.supplement ? <textarea ref={textField} aria-label={'给方案 ' + slot + ' 提修改意见'}
      className="platform-workflow-field" rows={3} placeholder="写下你的想法…" maxLength={10000}
      value={draft.supplement} onChange={(event) => edit({ supplement: event.target.value })} />
      : <button className="workflow-link" type="button" onClick={() => setWriting(true)}>
        <Plus size={15} />{draft.selected.length ? '补充一句' : '其他想法'}
      </button>}
    {(text || pending) && <div className="workflow-quote">
      <strong>{pending ? '正在核对发给方案 ' : '将发送给方案 '}{slot}{pending && ' 的意见'}</strong>
      <p>{pending?.body.text ?? text}</p>
    </div>}
    {tooLong && <p role="alert">意见合计超过 10000 字，请精简后再发。</p>}
    {!canSend && <p>{reason}。会话可接收时再手动发送。</p>}
    {draft.message && <p role="status">{draft.message}</p>}
    <div className="workflow-actions">
      {pending ? <>
        <button type="button" className="platform-workflow-quiet-button" disabled={draft.busy}
          onClick={() => void submit('check')}>{draft.busy ? '正在核对…' : '核对发送结果'}</button>
        {!draft.busy && pending.missing &&
          <button type="button" disabled={!canSend} className="platform-workflow-primary-button" onClick={() => void submit('retry')}>
            重试原发送
          </button>}
      </> : <>
        <button type="button" className="platform-workflow-quiet-button" onClick={() => {
          drafts.write(key, fresh(binding))
          setEditing(false)
          setWriting(false)
          requestAnimationFrame(() => editButton.current?.focus())
        }}>取消</button>
        <button type="button" className="platform-workflow-primary-button workflow-inline"
          disabled={!text || tooLong || !canSend} onClick={() => void submit('send')}>
          <Send size={16} />发送给方案 {slot}
        </button>
      </>}
    </div>
  </section>
}
