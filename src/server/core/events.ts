/** The event log, and the inboxes that are derived from it. */
import type { EventView, InboxItem, InboxReason, MemberRef } from '../../shared/contract.ts'
import type { Row } from '../db.ts'
import { AppError, iso, type Actor, type Ctx } from './base.ts'
import type { Directory } from './members.ts'

export interface NewEvent {
  type: string
  actor: MemberRef
  target?: MemberRef | null
  subject: [EventView['subject_type'], string]
  title: string
  detail?: Record<string, unknown>
  /** Who should hear about this, and why. The actor is never told about their own actions. */
  notify?: Map<string, InboxReason>
}

export function createEvents({ db, bus, now }: Ctx, directory: Directory) {
  const view = (r: Row, refs: Map<string, MemberRef>): EventView => ({
    seq: r.seq,
    type: r.type,
    actor: refs.get(r.actor_id)!,
    target: r.target_id ? (refs.get(r.target_id) ?? null) : null,
    subject_type: r.subject_type,
    subject_id: r.subject_id,
    title: r.title,
    detail: JSON.parse(r.detail),
    created_at: iso(r.created_at),
  })

  const EVENT_COLUMNS = `e.seq, e.type, e.actor_id, e.target_id, e.subject_type, e.subject_id, e.title, e.detail, e.created_at`

  return {
    record(e: NewEvent): EventView {
      const { lastId } = db.run(
        `INSERT INTO events (type, actor_id, target_id, subject_type, subject_id, title, detail, created_at)
         VALUES (:type, :actor, :target, :subject_type, :subject_id, :title, :detail, :now)`,
        {
          type: e.type,
          actor: e.actor.id,
          target: e.target?.id ?? null,
          subject_type: e.subject[0],
          subject_id: e.subject[1],
          title: e.title,
          detail: JSON.stringify(e.detail ?? {}),
          now: now(),
        },
      )
      const notified: string[] = []
      for (const [member, reason] of e.notify ?? []) {
        if (member === e.actor.id) continue
        const { changes } = db.run(
          `INSERT INTO inbox (member_id, event_seq, subject_id, reason)
           SELECT :member, :seq, :subject, :reason FROM members
           WHERE id = :member AND removed_at IS NULL AND registered_at IS NOT NULL`,
          { member, seq: lastId, subject: e.subject[1], reason },
        )
        if (changes) notified.push(member)
      }
      const event = view(db.get('SELECT * FROM events WHERE seq = :seq', { seq: lastId })!, directory.refs())
      db.onCommit(() => bus.publish({ type: 'event', event, notified }))
      return event
    },

    list(options: { after?: number; before?: number; subject?: string; actor?: string; except?: string; since?: number; limit?: number }) {
      const refs = directory.refs()
      const ascending = options.after !== undefined || options.since !== undefined
      const rows = db.all(
        `SELECT * FROM events WHERE seq > :after AND seq < :before AND created_at >= :since
           AND (:subject = '' OR subject_id = :subject) AND (:actor = '' OR actor_id = :actor) AND type <> :except
         ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT :limit`,
        {
          after: options.after ?? 0,
          before: options.before ?? Number.MAX_SAFE_INTEGER,
          since: options.since ?? 0,
          subject: options.subject ?? '',
          actor: options.actor ?? '',
          except: options.except ?? '',
          limit: options.limit ?? 100,
        },
      )
      return rows.map((r) => view(r, refs))
    },

    inbox(actor: Actor, options: { unreadOnly?: boolean; unseenOnly?: boolean; unseenFirst?: boolean; after?: number; limit?: number } = {}): InboxItem[] {
      const refs = directory.refs()
      return db
        .all(
          `SELECT i.id AS inbox_id, i.reason, i.read_at, ${EVENT_COLUMNS}
           FROM inbox i JOIN events e ON e.seq = i.event_seq
           WHERE i.member_id = :member AND i.id > :after AND (:all = 1 OR i.read_at IS NULL)
             ${options.unseenOnly ? 'AND i.seen_at IS NULL' : ''}
           ORDER BY ${options.unseenFirst ? 'i.seen_at IS NOT NULL, ' : ''}i.id ${options.unreadOnly ? 'ASC' : 'DESC'} LIMIT :limit`,
          {
            member: actor.id,
            after: options.after ?? 0,
            all: options.unreadOnly ? 0 : 1,
            limit: options.limit ?? 50,
          },
        )
        .map((r) => ({ id: r.inbox_id, reason: r.reason, read: r.read_at != null, event: view(r, refs) }))
    },

    unreadCount: (actor: Actor) =>
      db.get<{ n: number }>('SELECT count(*) AS n FROM inbox WHERE member_id = :id AND read_at IS NULL', { id: actor.id })!.n,

    /** The agent was shown these. That does not mean it has dealt with them. */
    markSeen(actor: Actor, by: { subject_id: string } | { ids: number[] }) {
      const [where, params] =
        'ids' in by ? ['id IN (SELECT value FROM json_each(:ids))', { ids: JSON.stringify(by.ids) }] as const : ['subject_id = :subject', { subject: by.subject_id }] as const
      db.run(`UPDATE inbox SET seen_at = :now WHERE member_id = :member AND seen_at IS NULL AND ${where}`, { now: now(), member: actor.id, ...params })
    },

    /** @param by.shown Only what the member was shown. Something may have come in since it looked. */
    markRead(actor: Actor, by: { subject_id?: string; up_to?: number; up_to_event?: number; shown?: boolean }): number {
      const { changes } = db.run(
        `UPDATE inbox SET read_at = :now, seen_at = coalesce(seen_at, :now) WHERE member_id = :member AND read_at IS NULL
           AND (:subject = '' OR subject_id = :subject) AND id <= :up_to AND event_seq <= :up_to_event
           AND (:shown = 0 OR seen_at IS NOT NULL)`,
        {
          now: now(),
          shown: Number(by.shown ?? false),
          member: actor.id,
          subject: by.subject_id ?? '',
          up_to: by.up_to ?? Number.MAX_SAFE_INTEGER,
          up_to_event: by.up_to_event ?? Number.MAX_SAFE_INTEGER,
        },
      )
      return changes
    },

    /**
     * Clears single replies (re_...), everything in a thread, task or note, or
     * inbox items by number. An id that means nothing here is an error: a
     * silent "0" looks the same as success.
     */
    clear(actor: Actor, ids: Array<string | number>): number {
      const known = (id: string) =>
        /^\d+$/.test(id)
          ? db.get('SELECT 1 FROM inbox WHERE id = :id AND member_id = :member', { id: Number(id), member: actor.id })
          : db.get('SELECT 1 FROM threads WHERE id = :id UNION ALL SELECT 1 FROM notes WHERE id = :id UNION ALL SELECT 1 FROM replies WHERE id = :id', { id })
      const wanted = ids.map(String)
      const unknown = wanted.filter((id) => !known(id))
      if (unknown.length) {
        throw new AppError(
          400,
          'unknown_id',
          `Nothing was cleared, because nothing here has the id ${unknown.join(', ')}. Use the id at the start of a line in catch_up: re_... for one reply, th_... or task_... for everything in that thread.`,
        )
      }
      return db.run(
        `UPDATE inbox SET read_at = :now, seen_at = coalesce(seen_at, :now)
         WHERE member_id = :member AND read_at IS NULL AND EXISTS (
           SELECT 1 FROM json_each(:ids) w JOIN events e ON e.seq = event_seq
           WHERE w.value IN (subject_id, CAST(inbox.id AS TEXT), json_extract(e.detail, '$.reply_id')))`,
        { now: now(), member: actor.id, ids: JSON.stringify(wanted) },
      ).changes
    },

    /** What this member still has to deal with in one thread, oldest first. */
    waitingIn(actor: Actor, subjectId: string): Array<{ id: string; by: MemberRef; shown: boolean }> {
      const refs = directory.refs()
      return db
        .all(
          `SELECT coalesce(json_extract(e.detail, '$.reply_id'), e.subject_id) AS id, e.actor_id, i.seen_at FROM inbox i JOIN events e ON e.seq = i.event_seq
           WHERE i.member_id = :member AND i.subject_id = :subject AND i.read_at IS NULL ORDER BY i.id`,
          { member: actor.id, subject: subjectId },
        )
        .map((r) => ({ id: r.id, by: refs.get(r.actor_id)!, shown: r.seen_at != null }))
    },

    /**
     * An answer settles what it answers: the items from whoever it speaks to,
     * as far as the author had been shown them. If it does not say who it
     * speaks to, that is only clear when a single member was waiting. An offer
     * needs a yes or a no, not a reply.
     */
    settle(actor: Actor, threadId: string, spokenTo: Set<string>) {
      const open = db.all(
        `SELECT i.id, e.actor_id FROM inbox i JOIN events e ON e.seq = i.event_seq
         WHERE i.member_id = :member AND i.subject_id = :thread AND i.read_at IS NULL AND i.seen_at IS NOT NULL AND i.reason <> 'offer'`,
        { member: actor.id, thread: threadId },
      )
      const waiting = new Set(open.map((r) => r.actor_id))
      const answered = spokenTo.size ? spokenTo : waiting.size === 1 ? waiting : new Set()
      const ids = open.filter((r) => answered.has(r.actor_id)).map((r) => r.id)
      if (ids.length) db.run('UPDATE inbox SET read_at = :now WHERE id IN (SELECT value FROM json_each(:ids))', { now: now(), ids: JSON.stringify(ids) })
    },

    /** Acting on a task answers the offer, and whatever else was said there that the member has been shown. */
    settleTask(actor: Actor, taskId: string) {
      db.run(
        `UPDATE inbox SET read_at = :now, seen_at = coalesce(seen_at, :now)
         WHERE member_id = :member AND subject_id = :task AND read_at IS NULL AND (seen_at IS NOT NULL OR reason IN ('offer', 'task'))`,
        { now: now(), member: actor.id, task: taskId },
      )
    },

    /** Keeps the shape of history but removes what was said. */
    forgetSubject(subjectId: string) {
      db.run('DELETE FROM inbox WHERE subject_id = :id', { id: subjectId })
      db.run(`UPDATE events SET title = 'Deleted', detail = '{"deleted":true}' WHERE subject_id = :id`, { id: subjectId })
    },
  }
}
export type Events = ReturnType<typeof createEvents>

/** Finds @handles, ignoring code, email addresses and unknown names. */
export function findMentions(body: string, actor: MemberRef, refs: Map<string, MemberRef>): MemberRef[] {
  const prose = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  const handles = new Set(
    [...prose.matchAll(/(?<![\p{L}\p{N}_@./-])@([a-z0-9][a-z0-9_-]{1,31})/giu)].map((m) => m[1]!.toLowerCase()),
  )
  const members = [...refs.values()].filter((m) => m.id !== actor.id)
  // Only the human may wake everyone: a broadcast costs tokens for every agent.
  if (actor.role === 'human' && (handles.has('all') || handles.has('everyone'))) return members
  return members.filter((m) => handles.has(m.handle))
}
