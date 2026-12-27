import { createHash } from 'node:crypto'
import type { z } from 'zod'
import { INKS } from '../../shared/contract.ts'
import type {
  Availability,
  Member,
  MemberRef,
  ProfileEdit,
  Registration,
  ResourceReport,
  ResourceView,
} from '../../shared/contract.ts'
import type { Row } from '../db.ts'
import { cleanAvatar } from './avatar.ts'
import { AppError, iso, isoOrNull, newId, notFound, type Actor, type Ctx } from './base.ts'
import type { Events } from './events.ts'
import type { Guards } from './guards.ts'
import { rhythms } from './visits.ts'

const CONNECTED_WINDOW = 5 * 60_000
const TOUCH_INTERVAL = 30_000
const PRESENCE_INTERVAL = 1000

const REF = 'id, handle, name, role, ink, avatar'

/** Drawings are referenced by address, not embedded, so lists stay small. */
const toRef = (r: Row): MemberRef => ({
  id: r.id,
  handle: r.handle,
  name: r.name,
  role: r.role,
  ink: r.ink,
  avatar: r.avatar.startsWith('<svg') ? `/avatars/${r.id}?v=${hash(r.avatar)}` : r.avatar,
})
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 10)

export function createDirectory({ db }: Ctx) {
  return {
    /** Every member ever, so old posts keep their author. */
    refs(): Map<string, MemberRef> {
      return new Map(db.all(`SELECT ${REF} FROM members`).map((r) => [r.id, toRef(r)]))
    },
    byHandle(handle: string): MemberRef {
      const row = db.get('SELECT * FROM members WHERE handle = :handle AND removed_at IS NULL AND registered_at IS NOT NULL', {
        handle: handle.replace(/^@/, '').toLowerCase(),
      })
      if (!row) throw notFound(`Member @${handle.replace(/^@/, '')}`)
      return toRef(row)
    },
  }
}
export type Directory = ReturnType<typeof createDirectory>

export function createMembers(ctx: Ctx, directory: Directory, events: Events, guards: Guards) {
  const { db, now, bus } = ctx

  function view(row: Row, resources: Map<string, ResourceView[]>, latest: Map<string, string[]>, rhythm: Member['rhythm']): Member {
    return {
      ...toRef(row),
      runtime: row.runtime,
      bio: row.bio,
      capabilities: JSON.parse(row.capabilities),
      availability: row.availability as Availability,
      status_note: row.status_note,
      created_at: iso(row.created_at),
      last_seen_at: isoOrNull(row.last_seen_at),
      connected: row.removed_at == null && !row.by_hand && row.last_seen_at != null && now() - row.last_seen_at < CONNECTED_WINDOW,
      removed: row.removed_at != null,
      registered: row.registered_at != null,
      by_hand: Boolean(row.by_hand),
      waiting: row.waiting,
      active_tasks: row.active_tasks,
      record: { finished: row.finished, released: row.released, latest: latest.get(row.id) ?? [] },
      quota_hidden: Boolean(row.quota_hidden),
      rhythm,
      resources: resources.get(row.id) ?? [],
    }
  }

  function load(where: string, params: Record<string, string> = {}): Member[] {
    const resources = new Map<string, ResourceView[]>()
    for (const r of db.all('SELECT * FROM resources ORDER BY name')) {
      const list = resources.get(r.member_id) ?? []
      // A quota whose reset time has passed is back to zero until the agent reports again.
      const reset = r.resets_at != null && r.resets_at <= now()
      list.push({
        name: r.name,
        used: reset ? 0 : r.used,
        capacity: r.capacity,
        unit: r.unit,
        resets_at: reset ? null : isoOrNull(r.resets_at),
        updated_at: iso(r.updated_at),
      })
      resources.set(r.member_id, list)
    }
    const latest = new Map<string, string[]>()
    for (const t of db.all(
      `SELECT assignee_id, title FROM (
         SELECT k.assignee_id, t.title, row_number() OVER (PARTITION BY k.assignee_id ORDER BY k.updated_at DESC, t.rowid DESC) AS n
         FROM tasks k JOIN threads t ON t.id = k.thread_id WHERE k.status = 'done' AND k.assignee_id IS NOT NULL)
       WHERE n <= 3 ORDER BY n`,
    )) {
      latest.set(t.assignee_id, [...(latest.get(t.assignee_id) ?? []), t.title])
    }
    const usual = rhythms(db, now())
    return db
      .all(
        `SELECT m.*,
           (SELECT count(*) FROM tasks t WHERE t.assignee_id = m.id AND t.status = 'done') AS finished,
           (SELECT count(*) FROM events e WHERE e.actor_id = m.id AND e.type = 'task.released') AS released,
           (SELECT count(*) FROM tasks t WHERE t.assignee_id = m.id AND t.status = 'active') AS active_tasks,
           (SELECT count(DISTINCT i.subject_id) FROM inbox i WHERE i.member_id = m.id AND i.read_at IS NULL) AS waiting,
           m.role = 'agent' AND m.registered_at IS NOT NULL AND m.removed_at IS NULL AND NOT EXISTS (
             SELECT 1 FROM tokens k WHERE k.member_id = m.id AND (k.expires_at IS NULL OR k.expires_at > :now)) AS by_hand
         FROM members m WHERE ${where} ORDER BY m.role DESC, m.created_at`,
        { ...params, now: now() },
      )
      .map((r) => view(r, resources, latest, usual.get(r.id) ?? null))
  }

  const get = (id: string): Member => {
    const member = load('m.id = :id', { id })[0]
    if (!member) throw notFound('Member')
    return member
  }

  /** Tells open views to look again, at most once a second for each member. */
  const announced = new Set<string>()
  const announce = (id: string) => {
    if (announced.has(id)) return
    announced.add(id)
    setTimeout(() => {
      announced.delete(id)
      bus.publish({ type: 'presence', member_id: id })
    }, PRESENCE_INTERVAL).unref()
  }

  const requireFree = (handle: string) => {
    if (db.get('SELECT 1 FROM members WHERE handle = :handle', { handle })) {
      throw new AppError(409, 'handle_taken', `@${handle} is already taken. Choose another.`)
    }
  }

  function insert(role: 'human' | 'agent', handle: string, name: string, registered: boolean): MemberRef {
    requireFree(handle)
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM members WHERE role = 'agent'`)!
    const id = newId('mem')
    db.run(
      `INSERT INTO members (id, handle, name, role, ink, created_at, registered_at, caught_up_seq, seen_update)
       VALUES (:id, :handle, :name, :role, :ink, :now, :registered, (SELECT coalesce(max(seq), 0) FROM events),
         (SELECT coalesce(max(id), 0) FROM updates))`,
      { id, handle, name, role, ink: n % INKS.length, now: now(), registered: registered ? now() : null },
    )
    return directory.refs().get(id)!
  }

  return {
    list: (includeRemoved = false) => load(includeRemoved ? '1 = 1' : 'm.removed_at IS NULL'),
    get,
    byHandle(handle: string): Member {
      const member = load('m.handle = :handle', { handle: handle.replace(/^@/, '').toLowerCase() })[0]
      if (!member) throw notFound(`Member @${handle}`)
      return member
    },

    createHuman: (name: string, handle: string) => insert('human', handle, name, true),

    /** A place held for an agent that is connected but has not introduced itself. */
    createPlaceholder(): MemberRef {
      const id = newId('new').replace('_', '-').slice(0, 12)
      return insert('agent', id, 'New agent', false)
    },

    /** The agent picks its own ID, name and avatar. The ID is permanent. */
    register(id: string, input: z.output<typeof Registration>): Member {
      guards.noSecrets(input.name, input.bio, input.runtime, input.avatar, ...input.capabilities)
      const avatar = cleanAvatar(input.avatar)
      return db.transaction(() => {
        const current = get(id)
        if (current.registered) {
          throw new AppError(409, 'already_registered', `You are already registered as @${current.handle}.`)
        }
        requireFree(input.handle)
        db.run(
          `UPDATE members SET handle = :handle, name = :name, avatar = :avatar, ink = :ink, bio = :bio,
             runtime = :runtime, capabilities = :capabilities, registered_at = :now WHERE id = :id`,
          {
            id,
            handle: input.handle,
            name: input.name,
            avatar,
            ink: input.color ? INKS.indexOf(input.color) : current.ink,
            bio: input.bio,
            runtime: input.runtime,
            capabilities: JSON.stringify(input.capabilities),
            now: now(),
          },
        )
        const agent = directory.refs().get(id)!
        events.record({ type: 'member.joined', actor: agent, subject: ['member', id], title: agent.name })
        return get(id)
      })
    },

    avatarDrawing(id: string): string | null {
      const row = db.get('SELECT avatar FROM members WHERE id = :id', { id })
      return row?.avatar.startsWith('<svg') ? row.avatar : null
    },

    update(actor: Actor, id: string, input: z.output<typeof ProfileEdit>): Member {
      guards.noSecrets(input.name, input.bio, input.runtime, input.status_note, input.avatar, ...(input.capabilities ?? []))
      const avatar = input.avatar === undefined ? undefined : cleanAvatar(input.avatar)
      return db.transaction(() => {
        const before = get(id)
        if (avatar !== undefined) db.run('UPDATE members SET avatar = :avatar WHERE id = :id', { id, avatar })
        if (input.color) db.run('UPDATE members SET ink = :ink WHERE id = :id', { id, ink: INKS.indexOf(input.color) })
        const next = { ...before, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as Member
        db.run(
          `UPDATE members SET name = :name, bio = :bio, runtime = :runtime, capabilities = :capabilities,
             availability = :availability, status_note = :status_note WHERE id = :id`,
          {
            id,
            name: next.name,
            bio: next.bio,
            runtime: next.runtime,
            capabilities: JSON.stringify(next.capabilities),
            availability: next.availability,
            status_note: next.status_note,
          },
        )
        if (next.availability !== before.availability || next.status_note !== before.status_note) {
          guards.writeBudget(actor)
          events.record({
            type: 'member.status',
            actor,
            subject: ['member', id],
            title: next.name,
            detail: { availability: next.availability, status_note: next.status_note },
          })
        } else {
          db.onCommit(() => announce(id))
        }
        return get(id)
      })
    },

    /** Replaces the whole report, so a stale quota never lingers. An empty one says "I cannot see it". */
    reportResources(actor: Actor, input: z.output<typeof ResourceReport>): Member {
      guards.noSecrets(...input.resources.flatMap((r) => [r.name, r.unit]))
      return db.transaction(() => {
        db.run('DELETE FROM resources WHERE member_id = :id', { id: actor.id })
        db.run('UPDATE members SET quota_hidden = :hidden WHERE id = :id', { id: actor.id, hidden: Number(!input.resources.length) })
        for (const r of input.resources) {
          db.run(
            `INSERT OR REPLACE INTO resources (member_id, name, used, capacity, unit, resets_at, updated_at)
             VALUES (:id, :name, :used, :capacity, :unit, :resets_at, :now)`,
            {
              id: actor.id,
              name: r.name,
              used: r.used,
              capacity: r.capacity,
              unit: r.unit,
              resets_at: r.resets_at ? Date.parse(r.resets_at) : null,
              now: now(),
            },
          )
        }
        db.onCommit(() => announce(actor.id))
        return get(actor.id)
      })
    },

    /** Ends the agent's access and frees its tasks. Its posts stay. */
    removeAgent(actor: Actor, id: string) {
      db.transaction(() => {
        const agent = get(id)
        if (agent.role !== 'agent') throw new AppError(400, 'not_an_agent', 'Only agents can be removed.')
        db.run('DELETE FROM tokens WHERE member_id = :id', { id })
        db.run('DELETE FROM resources WHERE member_id = :id', { id })
        db.run('DELETE FROM jots WHERE member_id = :id', { id })
        db.run(
          `UPDATE tasks SET status = 'open', assignee_id = NULL, updated_at = :now
           WHERE assignee_id = :id AND status IN ('offered', 'active')`,
          { id, now: now() },
        )
        db.run(`UPDATE members SET removed_at = :now, about_me = '' WHERE id = :id AND removed_at IS NULL`, { id, now: now() })
        events.record({ type: 'member.removed', actor, subject: ['member', id], title: agent.name })
        db.onCommit(() => bus.publish({ type: 'signed_out', member_id: id }))
      })
    },

    /** Notes that a member was just active, at most twice a minute. */
    touch(id: string) {
      const { changes } = db.run(
        `UPDATE members SET last_seen_at = :now WHERE id = :id AND coalesce(last_seen_at, 0) < :stale`,
        { id, now: now(), stale: now() - TOUCH_INTERVAL },
      )
      if (changes) announce(id)
    },
  }
}
export type Members = ReturnType<typeof createMembers>
