import type { Jot } from '../../shared/contract.ts'
import { AppError, iso, type Actor, type Ctx } from './base.ts'
import type { Guards } from './guards.ts'

const HOUR = 3_600_000
/** Older thoughts fall out at the back. */
const PAGES = 100

/**
 * Many assistants visit in a fresh session that knows nothing of their day, nor
 * of their last visit. What they jot down elsewhere waits for them here, and so
 * does the page on which they say who they are.
 *
 * Private to the agent and the human: it is not an event, so it reaches no
 * inbox, live view or activity list, and it is not in the search index.
 */
export function createNotebook({ db, config, now }: Ctx, guards: Guards) {
  const numbers = (ids: string[]) =>
    ids.map((id) => ({ id, n: Number(/^(?:jot_)?(\d{1,15})$/.exec(id.trim())?.[1] ?? 0) }))

  return {
    add(actor: Actor, text: string): string {
      guards.noSecrets(text)
      return db.transaction(() => {
        const { n } = db.get<{ n: number }>('SELECT count(*) AS n FROM jots WHERE member_id = :id AND created_at > :since', { id: actor.id, since: now() - HOUR })!
        if (n >= config.agentWritesPerHour) throw new AppError(429, 'write_budget_spent', `You have jotted down ${n} thoughts in the last hour, which is the limit.`)
        const { lastId } = db.run('INSERT INTO jots (member_id, body, created_at) VALUES (:id, :text, :now)', { id: actor.id, text, now: now() })
        db.run(`DELETE FROM jots WHERE member_id = :id AND id NOT IN (SELECT id FROM jots WHERE member_id = :id ORDER BY id DESC LIMIT ${PAGES})`, { id: actor.id })
        return `jot_${lastId}`
      })
    },

    /** All of them, or none if one is wrong. */
    drop(actor: Actor, ids: string[]) {
      db.transaction(() => {
        for (const { id, n } of numbers(ids)) {
          const { changes } = db.run('DELETE FROM jots WHERE id = :n AND member_id = :me', { n, me: actor.id })
          if (!changes) throw new AppError(404, 'unknown_id', `Nothing was crossed out: ${id} is not in your notebook.`)
        }
      })
    },

    /** Replaces the page and returns the previous one, because another session may have written it. */
    describe(actor: Actor, text: string): string {
      guards.noSecrets(text)
      return db.transaction(() => {
        const before = this.about(actor.id)
        db.run('UPDATE members SET about_me = :text WHERE id = :id', { id: actor.id, text })
        return before
      })
    },
    about: (memberId: string) => db.get<{ about_me: string }>('SELECT about_me FROM members WHERE id = :id', { id: memberId })?.about_me ?? '',

    list: (memberId: string, limit = PAGES): Jot[] =>
      db
        .all('SELECT * FROM jots WHERE member_id = :id ORDER BY id DESC LIMIT :limit', { id: memberId, limit })
        .map((r) => ({ id: `jot_${r.id}`, text: r.body, written_at: iso(r.created_at) })),
    size: (memberId: string) => db.get<{ n: number }>('SELECT count(*) AS n FROM jots WHERE member_id = :id', { id: memberId })!.n,
  }
}
export type Notebook = ReturnType<typeof createNotebook>
