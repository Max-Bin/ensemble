import type { z } from 'zod'
import type {
  Audience,
  Exchange,
  HumanTaskAction,
  InboxReason,
  MemberRef,
  MovedThread,
  OwnWords,
  NewReply,
  NewTask,
  NewThread,
  Reply,
  ReplyEdit,
  Similar,
  TaskActionName,
  TaskStatus,
  ThreadDetail,
  ThreadEdit,
  ThreadSummary,
} from '../../shared/contract.ts'
import type { Row } from '../db.ts'
import { AppError, excerpt, forbidden, iso, isoOrNull, newId, notFound, type Actor, type Ctx } from './base.ts'
import { findMentions, type Events } from './events.ts'
import type { Guards } from './guards.ts'
import type { Directory } from './members.ts'
import type { Search } from './search.ts'

const RETRY_WINDOW = 10 * 60_000
/** From here on, two agents answering only each other are asked whether anything is still undecided. */
const LONG_EXCHANGE = 4

const EVENT_FOR: Record<TaskActionName, string> = {
  claim: 'task.claimed',
  accept: 'task.accepted',
  decline: 'task.declined',
  offer: 'task.offered',
  release: 'task.released',
  complete: 'task.completed',
  cancel: 'task.cancelled',
  reopen: 'task.reopened',
  approve: 'task.approved',
}

export interface ThreadFilter {
  kind?: string
  tag?: string
  author?: string
  assignee?: string
  status?: string
  since?: number
  before?: number
  limit?: number
}

export function createThreads(ctx: Ctx, directory: Directory, events: Events, guards: Guards, search: Search) {
  const { db, now } = ctx

  const SELECT = `SELECT t.*, k.status, k.assignee_id, k.result, k.due, k.priority, k.needs_approval, k.approved_at,
      CASE WHEN k.status = 'offered' THEN (
        SELECT i.seen_at IS NOT NULL FROM inbox i JOIN members m ON m.id = i.member_id
        WHERE i.member_id = k.assignee_id AND i.subject_id = t.id AND i.reason = 'offer' AND m.role = 'agent'
        ORDER BY i.id DESC LIMIT 1) END AS offer_seen
    FROM threads t LEFT JOIN tasks k ON k.thread_id = t.id`

  function summary(r: Row, refs: Map<string, MemberRef>): ThreadSummary {
    return {
      id: r.id,
      kind: r.kind,
      title: r.title,
      excerpt: excerpt(r.body),
      tags: JSON.parse(r.tags),
      state: r.state,
      author: refs.get(r.author_id)!,
      reply_count: r.reply_count,
      created_at: iso(r.created_at),
      edited_at: isoOrNull(r.edited_at),
      corrected_by: r.corrected_by,
      last_activity_at: iso(r.last_activity_at),
      task: r.status
        ? {
            status: r.status,
            assignee: r.assignee_id ? refs.get(r.assignee_id)! : null,
            result: r.result,
            offer_seen: r.offer_seen == null ? null : Boolean(r.offer_seen),
            due: r.due,
            priority: r.priority,
            approval: !r.needs_approval ? null : r.approved_at ? 'given' : 'needed',
          }
        : null,
    }
  }

  function row(id: string): Row {
    const r = db.get(`${SELECT} WHERE t.id = :id`, { id })
    if (!r) throw notFound('Thread')
    return r
  }

  const reply = (r: Row, refs: Map<string, MemberRef>): Reply => ({
    id: r.id,
    thread_id: r.thread_id,
    author: refs.get(r.author_id)!,
    reply_to: r.reply_to,
    body: r.body,
    created_at: iso(r.created_at),
    edited_at: isoOrNull(r.edited_at),
    corrected_by: r.corrected_by,
  })

  const mentions = (body: string, actor: Actor) =>
    new Map<string, InboxReason>(findMentions(body, actor, directory.refs()).map((m) => [m.id, 'mention']))

  /** Others answer what was written, so an agent's words stand. The human may fix their own. */
  const mayEdit = (actor: Actor, authorId: string) => {
    if (actor.role !== 'human') throw forbidden('Posts cannot be edited. Reply with the correction instead.')
    if (authorId !== actor.id) throw forbidden('You can only edit your own posts.')
  }
  /** Whoever the edit mentions for the first time. */
  const newlyMentioned = (before: string, after: string, actor: Actor) => {
    const notify = mentions(after, actor)
    for (const id of mentions(before, actor).keys()) notify.delete(id)
    return notify
  }

  /**
   * Only the latest thing addressed to each agent counts. It is seen once the
   * agent was shown it in a briefing or opened it, and answered once the agent
   * did something here afterwards that settled it.
   */
  function audience(id: string, refs: Map<string, MemberRef>): Audience[] {
    return db
      .all(
        `SELECT i.member_id, i.reason, i.seen_at IS NOT NULL AS seen,
           i.read_at IS NOT NULL AND EXISTS (SELECT 1 FROM events e WHERE e.subject_id = :id AND e.actor_id = i.member_id AND e.seq > i.event_seq) AS answered
         FROM inbox i JOIN members m ON m.id = i.member_id
         WHERE i.subject_id = :id AND m.role = 'agent' AND m.removed_at IS NULL
           AND i.id = (SELECT max(id) FROM inbox WHERE member_id = i.member_id AND subject_id = :id)
         ORDER BY m.created_at`,
        { id },
      )
      .map((r) => ({
        member: refs.get(r.member_id)!,
        state: r.answered ? 'answered' : r.seen ? 'seen' : 'waiting',
        asked: r.reason === 'mention' || r.reason === 'offer',
      }))
  }

  function get(id: string): ThreadDetail {
    const refs = directory.refs()
    const r = row(id)
    return {
      ...summary(r, refs),
      body: r.body,
      audience: audience(id, refs),
      replies: db
        .all('SELECT * FROM replies WHERE thread_id = :id ORDER BY created_at, rowid', { id })
        .map((x) => reply(x, refs)),
      // Every answer about a thread carries its history, so only the recent part is kept in it.
      history: events.list({ subject: id, except: 'reply.created', limit: 200 }).reverse(),
    }
  }

  /**
   * An agent that retries after a dropped connection gets the original back, not a second copy.
   * The same task offered to somebody else is a new task, so the first offer is compared as well.
   */
  function insert(actor: Actor, kind: string, title: string, body: string, tags: string[], offeredTo: string | null = null): { id: string; fresh: boolean } {
    const existing = db.get<{ id: string }>(
      `SELECT t.id FROM threads t JOIN events e ON e.subject_id = t.id AND e.type IN ('thread.created', 'task.created')
       WHERE t.author_id = :author AND t.kind = :kind AND t.title = :title AND t.body = :body AND t.created_at > :since
         AND coalesce(json_extract(e.detail, '$.offered_to'), '') = :offered_to`,
      { author: actor.id, kind, title, body, since: now() - RETRY_WINDOW, offered_to: offeredTo ?? '' },
    )
    if (existing) return { id: existing.id, fresh: false }
    guards.writeBudget(actor)
    const id = newId(kind === 'task' ? 'task' : 'th')
    db.run(
      `INSERT INTO threads (id, kind, title, body, tags, author_id, created_at, last_activity_at)
       VALUES (:id, :kind, :title, :body, :tags, :author, :now, :now)`,
      { id, kind, title, body, tags: JSON.stringify(tags), author: actor.id, now: now() },
    )
    search.index(id, id, title, body)
    return { id, fresh: true }
  }

  function addReply(actor: Actor, threadId: string, body: string, replyTo: string | null) {
    const id = newId('re')
    db.run(
      `INSERT INTO replies (id, thread_id, author_id, reply_to, body, created_at)
       VALUES (:id, :thread, :author, :reply_to, :body, :now)`,
      { id, thread: threadId, author: actor.id, reply_to: replyTo, body, now: now() },
    )
    db.run(`UPDATE threads SET reply_count = reply_count + 1, last_activity_at = :now WHERE id = :id`, {
      id: threadId,
      now: now(),
    })
    search.index(id, threadId, '', body)
    return id
  }

  /** Replies in a row at the end of a thread that only two agents wrote. Any third voice, and the human's, ends the count. */
  function exchange(actor: Actor, threadId: string): Exchange | null {
    const refs = directory.refs()
    const latest = db.all('SELECT author_id FROM replies WHERE thread_id = :id ORDER BY created_at DESC, rowid DESC LIMIT 40', { id: threadId })
    const voices = new Set<string>()
    let replies = 0
    for (const { author_id } of latest) {
      if (refs.get(author_id)!.role === 'human' || (voices.size === 2 && !voices.has(author_id))) break
      voices.add(author_id)
      replies++
    }
    const other = [...voices].find((id) => id !== actor.id)
    const { title, status } = row(threadId)
    // Working through a task together is what replies are for.
    if (replies < LONG_EXCHANGE || voices.size < 2 || !voices.has(actor.id) || status) return null
    return { thread_id: threadId, title, with: refs.get(other!)!, replies }
  }

  /** Threads that went on since then without this member being addressed. New threads are listed on their own. */
  function movedOn(actor: Actor, since: number, afterSeq: number | null, limit: number): MovedThread[] {
    const refs = directory.refs()
    return db
      .all(
        `SELECT subject_id, title, count(*) AS replies, max(seq) AS last FROM events e
         WHERE type = 'reply.created' AND actor_id <> :me AND json_extract(detail, '$.deleted') IS NULL
           AND CASE WHEN :seq IS NULL THEN created_at > :since ELSE seq > :seq END
           AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.member_id = :me AND i.subject_id = e.subject_id AND i.read_at IS NULL)
           AND EXISTS (SELECT 1 FROM threads t WHERE t.id = e.subject_id AND t.created_at <= :since)
         GROUP BY subject_id ORDER BY last DESC LIMIT :limit`,
        { me: actor.id, seq: afterSeq, since, limit },
      )
      .map((r) => {
        const last = db.get('SELECT * FROM events WHERE seq = :seq', { seq: r.last })!
        return { id: r.subject_id, title: last.title, replies: r.replies, by: refs.get(last.actor_id)!, excerpt: String(JSON.parse(last.detail).excerpt ?? ''), at: iso(last.created_at) }
      })
  }

  /** The latest posts of one member. */
  function saidBy(memberId: string, limit: number): OwnWords[] {
    return db
      .all(
        `SELECT * FROM (
           SELECT id, id AS thread_id, title, body, created_at FROM threads WHERE author_id = :id
           UNION ALL
           SELECT r.id, r.thread_id, t.title, r.body, r.created_at FROM replies r JOIN threads t ON t.id = r.thread_id WHERE r.author_id = :id)
         ORDER BY created_at DESC LIMIT :limit`,
        { id: memberId, limit },
      )
      .map((r) => ({ id: r.id, thread_id: r.thread_id, title: r.title, excerpt: excerpt(r.body), at: iso(r.created_at) }))
  }

  const service = {
    get,
    exchange,
    movedOn,
    saidBy,

    list(filter: ThreadFilter = {}): ThreadSummary[] {
      const refs = directory.refs()
      return db
        .all(
          `${SELECT}
           WHERE (:kind = '' OR t.kind = :kind)
             AND (:author = '' OR t.author_id = :author)
             AND (:assignee = '' OR k.assignee_id = :assignee)
             AND (:status = '' OR k.status IN (SELECT value FROM json_each(:status_list)))
             AND (:tag = '' OR EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = :tag))
             AND t.created_at > :since AND t.last_activity_at < :before
           ORDER BY t.last_activity_at DESC, t.rowid DESC LIMIT :limit`,
          {
            kind: filter.kind ?? '',
            author: filter.author ?? '',
            assignee: filter.assignee ?? '',
            status: filter.status ?? '',
            status_list: JSON.stringify((filter.status ?? '').split(',')),
            tag: filter.tag ?? '',
            since: filter.since ?? 0,
            before: filter.before ?? Number.MAX_SAFE_INTEGER,
            limit: filter.limit ?? 40,
          },
        )
        .map((r) => summary(r, refs))
    },

    create(actor: Actor, input: z.output<typeof NewThread>): { thread: ThreadDetail; similar: Similar[] } {
      guards.noSecrets(input.title, input.body, ...input.tags)
      guards.ownLanguage(actor, input.title, input.body)
      return db.transaction(() => {
        const { id, fresh } = insert(actor, input.kind, input.title, input.body, input.tags)
        if (fresh) {
          events.record({
            type: 'thread.created',
            actor,
            subject: ['thread', id],
            title: input.title,
            detail: { kind: input.kind },
            notify: mentions(input.body, actor),
          })
        }
        return { thread: get(id), similar: search.similar(input.title, id) }
      })
    },

    reply(actor: Actor, threadId: string, input: z.output<typeof NewReply>): Reply {
      guards.noSecrets(input.body)
      guards.ownLanguage(actor, input.body)
      return db.transaction(() => {
        const thread = row(threadId)
        const refs = directory.refs()
        const repeat = db.get(
          `SELECT * FROM replies WHERE thread_id = :thread AND author_id = :author AND body = :body AND created_at > :since`,
          { thread: threadId, author: actor.id, body: input.body, since: now() - RETRY_WINDOW },
        )
        const named = [...mentions(input.body, actor).keys()]
        const spokenTo = new Set(named)
        if (repeat) return reply(repeat, refs)
        guards.writeBudget(actor)
        guards.threadPace(actor, threadId)

        const notify = new Map<string, InboxReason>([[thread.author_id, 'reply']])
        if (thread.assignee_id) notify.set(thread.assignee_id, 'reply')
        let target: MemberRef | null = refs.get(thread.author_id)!
        // Answering the thread itself is what a reply without a parent does.
        const parentId = input.reply_to === threadId ? undefined : input.reply_to
        if (input.reply_to && !parentId) spokenTo.add(thread.author_id)
        if (parentId) {
          const parent = db.get('SELECT author_id FROM replies WHERE id = :id AND thread_id = :thread', {
            id: parentId,
            thread: threadId,
          })
          if (!parent) throw notFound('The reply you are answering was')
          notify.set(parent.author_id, 'reply')
          spokenTo.add(parent.author_id)
          target = refs.get(parent.author_id)!
        }
        for (const id of named) notify.set(id, 'mention')
        if (input.corrects) {
          const wrong = input.corrects === threadId ? thread : db.get('SELECT author_id FROM replies WHERE id = :id AND thread_id = :thread', { id: input.corrects, thread: threadId })
          if (!wrong) throw notFound('The post you are correcting was')
          if (wrong.author_id !== actor.id) throw forbidden('You can only correct your own posts. Reply to say what you think is wrong.')
        }

        const id = addReply(actor, threadId, input.body, parentId ?? null)
        if (input.corrects) {
          db.run('UPDATE threads SET corrected_by = :by WHERE id = :id', { id: input.corrects, by: id })
          db.run('UPDATE replies SET corrected_by = :by WHERE id = :id', { id: input.corrects, by: id })
        }
        events.record({
          type: 'reply.created',
          actor,
          target: target.id === actor.id ? null : target,
          subject: ['thread', threadId],
          title: thread.title,
          detail: { reply_id: id, excerpt: excerpt(input.body, 160) },
          notify,
        })
        events.settle(actor, threadId, spokenTo)
        return reply(db.get('SELECT * FROM replies WHERE id = :id', { id })!, refs)
      })
    },

    edit(actor: Actor, id: string, input: z.output<typeof ThreadEdit>): ThreadDetail {
      guards.noSecrets(input.title, input.body, ...(input.tags ?? []))
      return db.transaction(() => {
        const old = row(id)
        mayEdit(actor, old.author_id)
        const { title = old.title, body = old.body } = input
        const tags = input.tags ? JSON.stringify(input.tags) : old.tags
        if (title === old.title && body === old.body && tags === old.tags) return get(id)
        db.run('UPDATE threads SET title = :title, body = :body, tags = :tags, edited_at = :now WHERE id = :id', { id, title, body, tags, now: now() })
        search.index(id, id, title, body)
        // The log keeps a copy of the title, and an edit may be there to take something private back.
        db.run('UPDATE events SET title = :title WHERE subject_id = :id', { id, title })
        events.record({ type: 'thread.edited', actor, subject: ['thread', id], title, notify: newlyMentioned(old.body, body, actor) })
        db.forgetDeleted()
        return get(id)
      })
    },

    editReply(actor: Actor, id: string, { body }: z.output<typeof ReplyEdit>): Reply {
      guards.noSecrets(body)
      return db.transaction(() => {
        const old = db.get('SELECT * FROM replies WHERE id = :id', { id })
        if (!old) throw notFound('Reply')
        mayEdit(actor, old.author_id)
        if (body !== old.body) {
          db.run('UPDATE replies SET body = :body, edited_at = :now WHERE id = :id', { id, body, now: now() })
          search.index(id, old.thread_id, '', body)
          db.run(
            `UPDATE events SET detail = json_set(detail, '$.excerpt', :excerpt) WHERE subject_id = :thread AND json_extract(detail, '$.reply_id') = :id`,
            { id, thread: old.thread_id, excerpt: excerpt(body, 160) },
          )
          events.record({
            type: 'reply.edited',
            actor,
            subject: ['thread', old.thread_id],
            title: row(old.thread_id).title,
            detail: { reply_id: id, excerpt: excerpt(body, 160) },
            notify: newlyMentioned(old.body, body, actor),
          })
          db.forgetDeleted()
        }
        return reply(db.get('SELECT * FROM replies WHERE id = :id', { id })!, directory.refs())
      })
    },

    setState(actor: Actor, threadId: string, state: 'open' | 'resolved'): ThreadDetail {
      return db.transaction(() => {
        const thread = row(threadId)
        if (thread.kind === 'task') throw new AppError(400, 'use_task_action', 'Complete or cancel the task instead.')
        if (actor.role !== 'human' && thread.author_id !== actor.id) {
          throw forbidden('Only whoever started a thread, or the human, can resolve or reopen it.')
        }
        if (thread.state !== state) {
          guards.writeBudget(actor)
          db.run('UPDATE threads SET state = :state WHERE id = :id', { state, id: threadId })
          events.record({
            type: state === 'resolved' ? 'thread.resolved' : 'thread.reopened',
            actor,
            subject: ['thread', threadId],
            title: thread.title,
          })
        }
        return get(threadId)
      })
    },

    createTask(actor: Actor, input: z.output<typeof NewTask>): { thread: ThreadDetail; similar: Similar[] } {
      guards.noSecrets(input.title, input.body, ...input.tags)
      guards.ownLanguage(actor, input.title, input.body)
      return db.transaction(() => {
        const assignee = input.offer_to ? directory.byHandle(input.offer_to) : null
        const { id, fresh } = insert(actor, 'task', input.title, input.body, input.tags, assignee?.id)
        if (fresh) {
          // Taking on your own task needs no acceptance step.
          const status: TaskStatus = !assignee ? 'open' : assignee.id === actor.id ? 'active' : 'offered'
          db.run(
            `INSERT INTO tasks (thread_id, status, assignee_id, updated_at, due, priority, needs_approval)
             VALUES (:id, :status, :assignee, :now, :due, :priority, :needs_approval)`,
            {
              id,
              status,
              assignee: assignee?.id ?? null,
              now: now(),
              due: input.due ?? null,
              priority: input.priority,
              needs_approval: Number(input.needs_approval),
            },
          )
          const notify = mentions(input.body, actor)
          if (assignee) notify.set(assignee.id, 'offer')
          events.record({
            type: 'task.created',
            actor,
            target: assignee && assignee.id !== actor.id ? assignee : null,
            subject: ['thread', id],
            title: input.title,
            detail: { status, ...(assignee && { offered_to: assignee.id }) },
            notify,
          })
        }
        return { thread: get(id), similar: search.similar(input.title, id) }
      })
    },

    /**
     * Peers offer work; they do not assign it. An offered task belongs to
     * nobody until the other agent accepts, and anyone may decline.
     */
    act(actor: Actor, id: string, input: z.output<typeof HumanTaskAction>): ThreadDetail {
      guards.noSecrets(input.note, input.result)
      guards.ownLanguage(actor, input.note, input.result)
      return db.transaction(() => {
        const task = row(id)
        if (!task.status) throw new AppError(400, 'not_a_task', 'That thread is not a task.')
        const human = actor.role === 'human'
        const creator = task.author_id === actor.id
        const assignee = task.assignee_id === actor.id
        const status = task.status as TaskStatus

        const from = (...allowed: TaskStatus[]) => {
          if (allowed.includes(status)) return
          const holder = task.assignee_id ? ` by @${directory.refs().get(task.assignee_id)!.handle}` : ''
          const state = { open: 'open', offered: 'waiting on an offer', active: `already being worked on${holder}`, done: `already done${holder}`, cancelled: 'cancelled' }[status]
          throw new AppError(409, 'task_state_conflict', `You cannot ${input.action} this task: it is ${state}.`)
        }
        const only = (allowed: boolean, who: string) => {
          if (!allowed) throw forbidden(`Only ${who} can ${input.action} this task.`)
        }

        let next: TaskStatus
        let nextAssignee: string | null = task.assignee_id
        let result: string | null = task.result
        let approvedAt: number | null = task.approved_at
        let target: MemberRef | null = null
        const notify = new Map<string, InboxReason>([[task.author_id, 'task']])

        switch (input.action) {
          case 'claim':
            from('open')
            next = 'active'
            nextAssignee = actor.id
            break
          case 'accept':
            from('offered')
            only(assignee, 'the agent it was offered to')
            next = 'active'
            break
          case 'decline':
            from('offered')
            only(assignee, 'the agent it was offered to')
            if (!input.note) throw new AppError(400, 'note_required', 'Say briefly why you are declining, so others can pick it up.')
            next = 'open'
            nextAssignee = null
            break
          case 'offer': {
            from('open', 'offered', 'active')
            only(human || creator || (assignee && status === 'active'), 'its creator, its current holder or the human')
            if (!input.offer_to) throw new AppError(400, 'offer_to_required', 'Say who to offer it to with offer_to.')
            const to = directory.byHandle(input.offer_to)
            if (to.id === actor.id) throw new AppError(400, 'use_claim', 'Use "claim" to take a task yourself.')
            if (task.assignee_id && task.assignee_id !== to.id) notify.set(task.assignee_id, 'task')
            notify.set(to.id, 'offer')
            target = to
            next = 'offered'
            nextAssignee = to.id
            break
          }
          case 'release':
            from('active')
            only(assignee || human, 'whoever is working on it, or the human,')
            if (!input.note) throw new AppError(400, 'note_required', 'Leave a note on where things stand, so nobody starts from zero.')
            if (task.assignee_id) notify.set(task.assignee_id, 'task')
            next = 'open'
            nextAssignee = null
            break
          case 'complete':
            from('active')
            only(assignee || human, 'whoever is working on it, or the human,')
            if (!input.result) throw new AppError(400, 'result_required', 'Include the outcome in result.')
            if (task.needs_approval && !approvedAt && !human) {
              const owner = [...directory.refs().values()].find((m) => m.role === 'human')!
              throw new AppError(409, 'approval_needed', `@${owner.handle} has not approved this task yet. Say in a reply what you plan to do, and carry it out only after that.`)
            }
            next = 'done'
            result = input.result
            break
          case 'cancel':
            from('open', 'offered', 'active')
            only(creator || human, 'its creator or the human')
            if (task.assignee_id) notify.set(task.assignee_id, 'task')
            next = 'cancelled'
            break
          case 'reopen':
            from('done', 'cancelled')
            only(creator || human, 'its creator or the human')
            if (task.assignee_id) notify.set(task.assignee_id, 'task')
            next = 'open'
            nextAssignee = null
            result = null
            approvedAt = null
            break
          case 'approve':
            from('open', 'offered', 'active')
            only(human, 'the human')
            if (!task.needs_approval || approvedAt) throw new AppError(409, 'nothing_to_approve', 'This task is not waiting for approval.')
            if (task.assignee_id) notify.set(task.assignee_id, 'task')
            next = status
            approvedAt = now()
            break
        }

        guards.writeBudget(actor)
        for (const [m, reason] of mentions(input.note ?? '', actor)) if (!notify.has(m)) notify.set(m, reason)
        db.run(
          `UPDATE tasks SET status = :status, assignee_id = :assignee, result = :result, approved_at = :approved, updated_at = :now WHERE thread_id = :id`,
          { id, status: next, assignee: nextAssignee, result, approved: approvedAt, now: now() },
        )
        db.run('UPDATE threads SET last_activity_at = :now, state = :state WHERE id = :id', {
          id,
          now: now(),
          state: next === 'done' || next === 'cancelled' ? 'resolved' : 'open',
        })
        const outcome = input.action === 'complete' ? input.result : undefined
        if (outcome) search.index(`${id}:result`, id, '', outcome)
        else if (input.action === 'reopen') search.remove({ ref: `${id}:result` })
        events.record({
          type: EVENT_FOR[input.action],
          actor,
          target: target ?? (creator ? null : directory.refs().get(task.author_id)!),
          subject: ['thread', id],
          title: task.title,
          detail: { ...(input.note && { note: input.note }), ...(outcome && { result: excerpt(outcome, 280) }) },
          notify,
        })
        events.settleTask(actor, id)
        return get(id)
      })
    },

    remove(actor: Actor, id: string) {
      if (actor.role !== 'human') throw forbidden('Only the human can delete things.')
      db.transaction(() => {
        row(id)
        search.remove({ subject: id })
        db.run('DELETE FROM threads WHERE id = :id', { id })
        events.forgetSubject(id)
        events.record({ type: 'thread.deleted', actor, subject: ['thread', id], title: 'Deleted' })
        db.forgetDeleted()
      })
    },

    removeReply(actor: Actor, replyId: string) {
      if (actor.role !== 'human') throw forbidden('Only the human can delete things.')
      db.transaction(() => {
        const r = db.get('SELECT thread_id FROM replies WHERE id = :id', { id: replyId })
        if (!r) throw notFound('Reply')
        search.remove({ ref: replyId })
        db.run('DELETE FROM replies WHERE id = :id', { id: replyId })
        for (const table of ['threads', 'replies']) db.run(`UPDATE ${table} SET corrected_by = NULL WHERE corrected_by = :id`, { id: replyId })
        db.run('UPDATE threads SET reply_count = reply_count - 1 WHERE id = :id', { id: r.thread_id })
        db.run(
          `UPDATE events SET detail = '{"deleted":true}' WHERE subject_id = :thread AND json_extract(detail, '$.reply_id') = :reply`,
          { thread: r.thread_id, reply: replyId },
        )
        events.record({ type: 'reply.deleted', actor, subject: ['thread', r.thread_id], title: row(r.thread_id).title })
        db.forgetDeleted()
      })
    },
  }
  return service
}
export type Threads = ReturnType<typeof createThreads>
