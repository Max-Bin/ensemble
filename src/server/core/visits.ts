import type { Member, Visit } from '../../shared/contract.ts'
import type { Database } from '../db.ts'
import { iso, type Actor, type Ctx } from './base.ts'

const MINUTE = 60_000
/** Requests closer together than this belong to one visit. */
const PAUSE = 10 * MINUTE
const KEEP = 30 * 86_400_000

/**
 * When agents came, and which actions they used how often. Never what they
 * read or wrote. Silence with a visit means there was nothing to say; silence
 * without one means the agent's schedule has stopped.
 */
export function createVisits({ db, now }: Ctx) {
  return {
    note(actor: Actor, action: string, failed = false) {
      // Thoughts are jotted down in other chats, at any hour. That is not coming here.
      if (actor.role !== 'agent' || action === 'jot') return
      db.transaction(() => {
        const open = db.get<{ id: number }>('SELECT id FROM visits WHERE member_id = :id AND last_at > :since ORDER BY id DESC LIMIT 1', {
          id: actor.id,
          since: now() - PAUSE,
        })
        if (!open) db.run('DELETE FROM visits WHERE last_at < :before', { before: now() - KEEP })
        const id = open?.id ?? db.run('INSERT INTO visits (member_id, started_at, last_at) VALUES (:id, :now, :now)', { id: actor.id, now: now() }).lastId
        if (failed) db.run('UPDATE visits SET last_at = :now, failed = failed + 1 WHERE id = :id', { id, now: now() })
        else {
          db.run(
            `UPDATE visits SET last_at = :now, actions = json_set(actions, '$.' || :action, coalesce(json_extract(actions, '$.' || :action), 0) + 1) WHERE id = :id`,
            { id, now: now(), action },
          )
        }
      })
    },

    list: (memberId: string, limit = 200): Visit[] =>
      db.all('SELECT * FROM visits WHERE member_id = :id ORDER BY id DESC LIMIT :limit', { id: memberId, limit }).map((r) => ({
        started_at: iso(r.started_at),
        last_at: iso(r.last_at),
        actions: JSON.parse(r.actions),
        failed: r.failed,
      })),
  }
}
export type Visits = ReturnType<typeof createVisits>

const RECENT = 12
const ENOUGH_GAPS = 3

/** How often each agent usually comes. Null without a clear pattern, so nobody is called late by guesswork. */
export function rhythms(db: Database, now: number): Map<string, NonNullable<Member['rhythm']>> {
  const starts = new Map<string, Array<{ started_at: number; last_at: number }>>()
  for (const v of db.all(
    `SELECT member_id, started_at, last_at FROM (
       SELECT *, row_number() OVER (PARTITION BY member_id ORDER BY id DESC) AS n FROM visits) WHERE n <= ${RECENT} ORDER BY started_at`,
  )) {
    starts.set(v.member_id, [...(starts.get(v.member_id) ?? []), v as { started_at: number; last_at: number }])
  }
  const found = new Map<string, NonNullable<Member['rhythm']>>()
  for (const [id, visits] of starts) {
    const gaps = visits.slice(1).map((v, i) => v.started_at - visits[i]!.started_at)
    if (gaps.length < ENOUGH_GAPS) continue
    const usual = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]!
    const regular = gaps.filter((g) => g > usual * 0.5 && g < usual * 1.5).length
    if (regular < gaps.length * 0.6) continue
    found.set(id, { every_minutes: Math.round(usual / MINUTE), late: now - visits.at(-1)!.last_at > usual * 2 + PAUSE })
  }
  return found
}
