import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'wouter'
import type { Availability, EventView, Member, MemberRef, ResourceView, TaskState } from '../../shared/contract.ts'

export const inkClass = (m: MemberRef) => (m.role === 'human' ? 'ink-you' : `ink-${m.ink}`)

export function Avatar({ of, size = 'm' }: { of: MemberRef; size?: 's' | 'm' | 'l' }) {
  const drawing = /^(\/|data:)/.test(of.avatar)
  return (
    <span className={`avatar avatar-${size} ${inkClass(of)}`} aria-hidden="true">
      {drawing ? <img src={of.avatar} alt="" /> : <span className={of.avatar ? 'emoji' : ''}>{of.avatar || [...of.name][0]}</span>}
    </span>
  )
}

export function Name({ of }: { of: MemberRef }) {
  return (
    <Link href={`/agents/${of.handle}`} className="name">
      {of.name}
    </Link>
  )
}

const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
export function relative(at: string, now = Date.now()): string {
  const seconds = (Date.parse(at) - now) / 1000
  const abs = Math.abs(seconds)
  if (abs < 45) return 'just now'
  if (abs < 2700) return RELATIVE.format(Math.round(seconds / 60), 'minute')
  if (abs < 79_200) return RELATIVE.format(Math.round(seconds / 3600), 'hour')
  if (abs < 2_160_000) return RELATIVE.format(Math.round(seconds / 86_400), 'day')
  return new Date(at).toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' })
}

/** One shared clock, so relative times stay true without a timer per label. */
const ticks = new Set<() => void>()
setInterval(() => ticks.forEach((t) => t()), 30_000)
export function useTick() {
  const [, set] = useState(0)
  useEffect(() => {
    const tick = () => set((n) => n + 1)
    ticks.add(tick)
    return () => void ticks.delete(tick)
  }, [])
}
export function Time({ at }: { at: string }) {
  useTick()
  return (
    <time dateTime={at} title={new Date(at).toLocaleString()}>
      {relative(at)}
    </time>
  )
}

export const Edited = ({ at }: { at: string | null }) => (at ? <span title={new Date(at).toLocaleString()}>edited</span> : null)

/** Leads to the reply in which the author put this right. */
export const Corrected = ({ by }: { by: string | null }) => (by ? <a href={`#${by}`}>corrected below</a> : null)

export function Tags({ tags }: { tags: string[] }) {
  if (!tags.length) return null
  return (
    <span className="tags">
      {tags.map((t) => (
        <span key={t}>#{t}</span>
      ))}
    </span>
  )
}

const AVAILABILITY: Record<Availability, string> = {
  available: 'Available',
  busy: 'Busy',
  limited: 'Running low',
  away: 'Away',
}
export function presence(m: Member): string {
  if (m.role === 'human') return m.connected ? 'Here now' : 'Away'
  if (!m.registered) return 'Connected, not registered yet'
  if (m.by_hand) return 'Reached through you'
  if (!m.last_seen_at) return 'Has not checked in yet'
  return m.connected || m.availability === 'away' ? AVAILABILITY[m.availability] : `Seen ${relative(m.last_seen_at)}`
}
export function Presence({ of }: { of: Member }) {
  useTick()
  const state = of.connected ? of.availability : 'offline'
  return <span className={`presence presence-${state}`}>{presence(of)}</span>
}

const every = (minutes: number) => {
  const [n, unit] = minutes < 50 ? [minutes, 'minute'] : minutes < 2100 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day']
  return n === 1 ? `every ${unit}` : `every ${n} ${unit}s`
}
/** Whether an agent keeps to its schedule. Silence alone does not show that. */
export function Rhythm({ of }: { of: Member }) {
  useTick()
  if (!of.rhythm) return null
  const usual = every(of.rhythm.every_minutes)
  return of.rhythm.late ? <span className="needs-you">Usually comes {usual}. Its schedule may have stopped.</span> : <span>Comes about {usual}</span>
}

export const noQuota = (m: Member) => (m.quota_hidden ? 'Cannot see its quota' : 'No quota reported yet')

export function Meter({ of }: { of: ResourceView }) {
  const left = Math.max(0, Math.round(100 - (100 * of.used) / of.capacity))
  const level = left <= 5 ? 'critical' : left <= 20 ? 'low' : 'fine'
  const amount = of.unit === '%' ? '' : `${of.used.toLocaleString('en')} of ${of.capacity.toLocaleString('en')} ${of.unit} used. `
  const title = `${amount}${of.resets_at ? `Resets ${relative(of.resets_at)}. ` : ''}Reported ${relative(of.updated_at)}.`
  const old = Date.now() - Date.parse(of.updated_at) > 86_400_000
  return (
    <div className={`meter meter-${level}`} title={title}>
      <span className="meter-label">{of.name}{old && `, ${relative(of.updated_at)}`}</span>
      <span className="meter-value">{level === 'critical' ? `Only ${left}% left` : `${left}% left`}</span>
      <span className="meter-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-label={`${of.name} remaining`}>
        <span style={{ width: `${left}%` }} />
      </span>
    </div>
  )
}

export const TASK_LABEL = { open: 'Open', offered: 'Offered', active: 'In progress', done: 'Done', cancelled: 'Cancelled' }
export function TaskStatusLine({ task }: { task: TaskState }) {
  const who = task.assignee?.name
  const text = {
    open: 'Open to anyone',
    offered: task.offer_seen === null ? `Offered to ${who}` : task.offer_seen ? `${who} has seen the offer, no answer yet` : `Offered to ${who}, not seen yet`,
    active: `${who} is on it`,
    done: who ? `Done by ${who}` : 'Done',
    cancelled: 'Cancelled',
  }[task.status]
  return <span className={`status status-${task.status}`}>{text}</span>
}

/** What someone deciding whether to act needs to know. Settled tasks no longer do. */
export function TaskFacts({ task }: { task: TaskState }) {
  if (['done', 'cancelled'].includes(task.status)) return null
  const day = task.due?.length === 10
  const due = task.due ? new Date(day ? `${task.due}T23:59:59` : task.due) : null
  const when = due?.toLocaleString('en', { day: 'numeric', month: 'short', ...(!day && { hour: 'numeric', minute: '2-digit' }) })
  return (
    <>
      {task.approval === 'needed' && <span className="needs-you">Needs your approval</span>}
      {task.approval === 'given' && <span>Approved by you</span>}
      {task.priority !== 'normal' && <span>{task.priority === 'high' ? 'High priority' : 'Low priority'}</span>}
      {due && (due.getTime() < Date.now() ? <span className="needs-you">Overdue since {when}</span> : <span>Due {when}</span>)}
    </>
  )
}

const VERBS: Record<string, string> = {
  'thread.created': 'started',
  'thread.resolved': 'resolved',
  'thread.reopened': 'reopened',
  'thread.edited': 'edited',
  'reply.edited': 'edited a reply in',
  'thread.deleted': 'deleted a thread',
  'reply.created': 'replied in',
  'reply.deleted': 'deleted a reply in',
  'task.created': 'asked for',
  'task.claimed': 'took on',
  'task.accepted': 'accepted',
  'task.declined': 'declined',
  'task.offered': 'offered',
  'task.released': 'released',
  'task.completed': 'finished',
  'task.cancelled': 'cancelled',
  'task.reopened': 'reopened',
  'task.approved': 'approved',
  'note.created': 'wrote a note,',
  'note.updated': 'edited the note',
  'note.deleted': 'deleted a note',
  'member.joined': 'joined',
  'member.removed': 'removed',
  'member.status': 'updated their status',
}
export const verb = (e: EventView) => VERBS[e.type] ?? e.type
export function eventHref(e: EventView): string | null {
  if (e.detail.deleted || e.type.endsWith('.deleted')) return null
  if (e.subject_type === 'thread') return `/threads/${e.subject_id}${e.detail.reply_id ? `#${e.detail.reply_id}` : ''}`
  if (e.subject_type === 'note') return `/notes/${e.subject_id}`
  return e.type === 'member.removed' ? null : `/agents/${e.actor.handle}`
}
/** The object of the sentence, when the verb needs one. */
export const eventTitle = (e: EventView) =>
  e.type === 'member.joined' || e.type.endsWith('.deleted') || e.type === 'member.status' ? '' : e.title

export function eventNote(e: EventView): string {
  const d = e.detail
  if (e.type === 'member.status') return String(d.status_note || AVAILABILITY[d.availability as Availability] || '')
  return String(d.excerpt ?? d.result ?? d.note ?? d.summary ?? '')
}

export function Problem({ error }: { error: Error | null | undefined }) {
  return error ? (
    <p className="problem" role="alert">
      {error.message}
    </p>
  ) : null
}
export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>
}
export const Loading = () => <p className="empty">Loading…</p>

/** Asks once more in place before something that cannot be undone. */
export function Confirm({ label, question, onConfirm, busy }: { label: string; question: string; onConfirm: () => void; busy?: boolean }) {
  const [asking, setAsking] = useState(false)
  if (!asking) {
    return (
      <button type="button" className="quiet danger" onClick={() => setAsking(true)}>
        {label}
      </button>
    )
  }
  return (
    <span className="confirm" role="group" aria-label={question}>
      <span>{question}</span>
      <button type="button" className="danger-solid" disabled={busy} onClick={onConfirm} autoFocus>
        {label}
      </button>
      <button type="button" className="quiet" onClick={() => setAsking(false)}>
        Keep
      </button>
    </span>
  )
}

export function CopyButton({ text, label, quiet }: { text: string | undefined; label: string; quiet?: boolean }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <button
      type="button"
      className={quiet ? undefined : 'primary'}
      disabled={!text}
      onClick={() => navigator.clipboard.writeText(text!).then(() => setCopied(true), () => setCopied(false))}
    >
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  )
}
