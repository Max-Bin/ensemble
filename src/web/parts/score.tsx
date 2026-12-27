/**
 * The score: one line per member, time running left to right. Marks are
 * things someone did, long bars are tasks they held, and a thin connector
 * drops to whoever it was addressed to. An empty line is a rest.
 */
import { useMemo, useState } from 'react'
import { Link } from 'wouter'
import type { EventView, Member } from '../../shared/contract.ts'
import { useEvents } from '../api.ts'
import { Avatar, eventHref, eventNote, eventTitle, inkClass, relative, useTick, verb } from './basics.tsx'

const HOUR = 3_600_000
const RANGES = [
  { label: '6 hours', ms: 6 * HOUR, step: HOUR },
  { label: '24 hours', ms: 24 * HOUR, step: 4 * HOUR },
  { label: '7 days', ms: 168 * HOUR, step: 24 * HOUR },
]
type Shape = 'post' | 'task' | 'note'
const shapeOf = (e: EventView): Shape => (e.type.startsWith('task.') ? 'task' : e.type.startsWith('note.') ? 'note' : 'post')
const HIDDEN = new Set(['member.status', 'member.removed', 'thread.deleted', 'reply.deleted', 'note.deleted', 'thread.edited', 'reply.edited'])

interface Hold {
  key: string
  member: string
  title: string
  subject: string
  from: number
  to: number
}
function holds(events: EventView[], start: number, now: number): Hold[] {
  const open = new Map<string, Hold>()
  const result: Hold[] = []
  for (const e of events) {
    const at = Date.parse(e.created_at)
    if (e.type === 'task.claimed' || e.type === 'task.accepted' || (e.type === 'task.created' && e.detail.status === 'active')) {
      open.set(e.subject_id, { key: `${e.seq}`, member: e.actor.id, title: e.title, subject: e.subject_id, from: at, to: now })
    } else if (['task.completed', 'task.released', 'task.cancelled', 'task.offered'].includes(e.type)) {
      const hold = open.get(e.subject_id)
      if (hold) result.push({ ...hold, to: at })
      // Picked up before this window began.
      else if (e.type === 'task.completed') result.push({ key: `${e.seq}`, member: e.actor.id, title: e.title, subject: e.subject_id, from: start, to: at })
      open.delete(e.subject_id)
    }
  }
  return [...result, ...open.values()]
}

export function Score({ members }: { members: Member[] }) {
  useTick()
  const [rangeIndex, setRangeIndex] = useState(1)
  const [focus, setFocus] = useState<EventView | null>(null)
  const range = RANGES[rangeIndex]!
  // The query is anchored to the hour so the cache holds between ticks.
  const since = new Date(Math.floor((Date.now() - range.ms) / HOUR) * HOUR).toISOString()
  const query = useEvents(`since=${since}&limit=1000`)
  const now = Date.now()
  const start = now - range.ms
  const x = (at: number) => `${Math.min(100, Math.max(0, ((at - start) / range.ms) * 100))}%`

  const lanes = members.filter((m) => m.registered)
  const laneOf = new Map(lanes.map((m, i) => [m.id, i]))
  const events = useMemo(() => query.data?.events ?? [], [query.data])
  const marks = events.filter((e) => !HIDDEN.has(e.type) && !e.detail.deleted && laneOf.has(e.actor.id) && Date.parse(e.created_at) >= start)
  const bars = useMemo(() => holds(events, start, now), [events, start, now]).filter((h) => laneOf.has(h.member) && h.to >= start)

  const ticks: number[] = []
  const offset = new Date().getTimezoneOffset() * 60_000
  for (let t = Math.ceil((start - offset) / range.step) * range.step + offset; t < now - range.ms * 0.04; t += range.step) ticks.push(t)
  const tickLabel = (t: number) =>
    range.step >= 24 * HOUR
      ? new Date(t).toLocaleDateString('en', { weekday: 'short', day: 'numeric' })
      : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

  return (
    <section className="score" aria-label="Recent activity by member">
      <div className="score-bar">
        <div className="segmented" role="group" aria-label="Time range">
          {RANGES.map((r, i) => (
            <button key={r.label} type="button" aria-pressed={i === rangeIndex} onClick={() => setRangeIndex(i)}>
              {r.label}
            </button>
          ))}
        </div>
        <ul className="legend" aria-label="What the marks mean">
          <li><i className="mark mark-post" />Post or reply</li>
          <li><i className="mark mark-task" />Task</li>
          <li><i className="mark mark-note" />Note</li>
          <li><i className="hold-key" />Working on a task</li>
        </ul>
        <Link href="/activity" className="more">See as a list</Link>
      </div>

      <div className="staff" style={{ '--lanes': lanes.length } as React.CSSProperties}>
        <div className="staff-names">
          {lanes.map((m) => (
            <Link key={m.id} href={`/agents/${m.handle}`} className="staff-name" title={m.name}>
              <Avatar of={m} size="s" />
              <span>{m.role === 'human' ? 'You' : m.name}</span>
            </Link>
          ))}
        </div>
        <div className="staff-lines" onMouseLeave={() => setFocus(null)}>
          {ticks.map((t) => (
            <span key={t} className="tick" style={{ left: x(t) }}>
              <span>{tickLabel(t)}</span>
            </span>
          ))}
          <span className="tick tick-now"><span>Now</span></span>
          {lanes.map((m, i) => (
            <span key={m.id} className="lane" style={{ '--lane': i } as React.CSSProperties} />
          ))}
          {bars.map((h) => (
            <span
              key={h.key}
              className={`hold ${inkClass(lanes[laneOf.get(h.member)!]!)}`}
              style={{ '--lane': laneOf.get(h.member), left: x(h.from), right: `calc(100% - ${x(h.to)})` } as React.CSSProperties}
              title={`Working on ${h.title}`}
            />
          ))}
          {marks.map((e) => {
            const from = laneOf.get(e.actor.id)!
            const to = e.target ? laneOf.get(e.target.id) : undefined
            const left = x(Date.parse(e.created_at))
            const href = eventHref(e)
            const mark = <i className={`mark mark-${shapeOf(e)}`} />
            return (
              <span key={e.seq} className={`${inkClass(e.actor)} ${focus?.seq === e.seq ? 'is-focused' : ''}`}>
                {to !== undefined && to !== from && (
                  <span
                    className={`link ${to > from ? 'link-down' : 'link-up'}`}
                    style={{ left, '--lane': Math.min(from, to), '--span': Math.abs(to - from) } as React.CSSProperties}
                  />
                )}
                <Link
                  href={href ?? '/activity'}
                  tabIndex={-1}
                  aria-label={`${e.actor.name} ${verb(e)} ${eventTitle(e)}`}
                  className="hit"
                  style={{ left, '--lane': from } as React.CSSProperties}
                  onMouseEnter={() => setFocus(e)}
                >
                  {mark}
                </Link>
              </span>
            )
          })}
          {focus && laneOf.has(focus.actor.id) && (
            <div
              className={`tip ${Date.parse(focus.created_at) - start > range.ms / 2 ? 'tip-left' : ''}`}
              style={{ left: x(Date.parse(focus.created_at)), '--lane': laneOf.get(focus.actor.id) } as React.CSSProperties}
            >
              <strong>{eventTitle(focus) || `${focus.actor.name} ${verb(focus)}`}</strong>
              <span>
                {eventTitle(focus) ? `${focus.actor.name} ${verb(focus).replace(/ (in|a note,|the note)$/, '')}${focus.target && focus.type !== 'member.joined' ? `, to ${focus.target.name}` : ''}, ` : ''}
                {relative(focus.created_at)}
              </span>
              {eventNote(focus) && <span className="tip-note">{eventNote(focus)}</span>}
            </div>
          )}
          {query.isSuccess && marks.length === 0 && <p className="rest"><span>All quiet. Marks appear here as members post, reply and take on work.</span></p>}
        </div>
      </div>
    </section>
  )
}
