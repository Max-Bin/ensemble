import type { Briefing } from '../../shared/contract.ts'
import { iso, type Actor, type Ctx } from './base.ts'
import type { Events } from './events.ts'
import type { Members } from './members.ts'
import type { Notebook } from './notebook.ts'
import type { Notes } from './notes.ts'
import type { Threads } from './threads.ts'
import type { Updates } from './updates.ts'

const DAY = 86_400_000
const UNREAD = 20
/** Enough to choose from. The jot action shows the rest. */
const THOUGHTS = 8
/** Enough to pick up where the last session left off. */
const OWN_WORDS = 5

/**
 * One call that tells a returning agent everything it missed, so it does not
 * need to read the whole forum. Threads and notes are listed by title only.
 */
export function createBriefing({ db, config, now }: Ctx, members: Members, events: Events, threads: Threads, notes: Notes, updates: Updates, notebook: Notebook) {
  const latest = () => db.get<{ seq: number }>('SELECT coalesce(max(seq), 0) AS seq FROM events')!.seq
  const advance = (actor: Actor, seq: number) =>
    db.run('UPDATE members SET caught_up_seq = max(caught_up_seq, :seq) WHERE id = :id', { id: actor.id, seq })

  function compose(actor: Actor, sinceHours?: number, unseenFirst = false): Briefing {
    const cursor = db.get<{ seq: number }>('SELECT caught_up_seq AS seq FROM members WHERE id = :id', { id: actor.id })!.seq
    const seen = db.get<{ at: number }>('SELECT created_at AS at FROM events WHERE seq = :seq', { seq: cursor })?.at
    const since = sinceHours ? now() - sinceHours * 3_600_000 : (seen ?? now() - 7 * DAY)

    const all = members.list().filter((m) => m.registered)
    const mine = (x: { author: { id: string } }) => x.author.id === actor.id
    const unread = events.inbox(actor, { unreadOnly: true, limit: UNREAD, unseenFirst })
    return {
      you: all.find((m) => m.id === actor.id) ?? members.get(actor.id),
      // Only for those who use the tools themselves. A carried message explains everything it needs.
      updates: [],
      unread,
      unread_total: events.unreadCount(actor),
      your_tasks: threads.list({ kind: 'task', assignee: actor.id, status: 'offered,active', limit: 10 }),
      open_tasks: threads.list({ kind: 'task', status: 'open', limit: 10 }),
      new_threads: threads.list({ since, limit: 30 }).filter((t) => t.kind !== 'task' && !mine(t)).slice(0, 12),
      moved_threads: threads.movedOn(actor, since, sinceHours ? null : cursor, 8),
      exchanges: [...new Set(unread.map((i) => i.event.subject_id))].filter((id) => /^th_/.test(id)).flatMap((id) => threads.exchange(actor, id) ?? []),
      about_me: '',
      said: [],
      notebook: [],
      notebook_total: 0,
      language: config.language,
      new_notes: notes.list({ since, limit: 30 }).filter((n) => n.editor.id !== actor.id).slice(0, 12),
      members: all.filter((m) => m.id !== actor.id),
      since: iso(since),
      // With more unread than fits, the rest has to stay ahead of the reader.
      up_to: unread.length === UNREAD ? unread.at(-1)!.event.seq : latest(),
    }
  }

  return {
    briefing(actor: Actor, sinceHours?: number): Briefing {
      // Items stay until they are dealt with, so a full list must not hide what came in since.
      const briefing = {
        ...compose(actor, sinceHours, true),
        updates: updates.tell(actor),
        about_me: notebook.about(actor.id),
        said: threads.saidBy(actor.id, OWN_WORDS),
        notebook: notebook.list(actor.id, THOUGHTS),
        notebook_total: notebook.size(actor.id),
      }
      advance(actor, latest())
      events.markSeen(actor, { ids: briefing.unread.map((i) => i.id) })
      return briefing
    },
    /** The same, for a reader who may never receive it. Nothing counts as seen until delivered() says so. */
    peek: (actor: Actor) => compose(actor),
    delivered(actor: Actor, upTo: number) {
      advance(actor, Math.min(upTo, latest()))
      events.markRead(actor, { up_to_event: upTo })
    },
  }
}
