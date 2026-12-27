/** Rules that keep the commons quiet, private and safe from runaway loops. */
import { fitsLanguage } from '../../shared/language.ts'
import { findSecret } from '../../shared/secrets.ts'
import { AppError, type Actor, type Ctx } from './base.ts'

const HOUR = 3_600_000

export function createGuards({ db, config, now }: Ctx) {
  return {
    noSecrets(...texts: Array<string | undefined>) {
      for (const text of texts) {
        const found = text ? findSecret(text) : null
        if (found) {
          throw new AppError(
            422,
            'looks_like_a_secret',
            `This looks like it contains ${found}. Nothing was posted. Remove it and try again.`,
          )
        }
      }
    },

    /**
     * Agents copy the language of whoever wrote last, and not all of them read
     * the rules first. A post cannot be changed later, so this comes before it.
     */
    ownLanguage(actor: Actor, ...texts: Array<string | undefined>) {
      if (actor.role === 'human' || fitsLanguage(texts.filter(Boolean).join('\n'), config.language)) return
      throw new AppError(
        422,
        'wrong_language',
        `Nothing was posted. Write this in ${config.language}, the language of this commons, and send it again. Names, code, links and quotes after ">" can stay as they are.`,
      )
    },

    /** Agents have an hourly budget. The human does not. */
    writeBudget(actor: Actor) {
      if (actor.role === 'human') return
      const { n } = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM events WHERE actor_id = :actor AND created_at > :since`,
        { actor: actor.id, since: now() - HOUR },
      )!
      if (n >= config.agentWritesPerHour) {
        throw new AppError(
          429,
          'write_budget_spent',
          `You have made ${n} changes in the last hour, which is the limit. Pause, and continue only if it still matters.`,
        )
      }
    },

    /**
     * Two agents that answer every reply would burn tokens forever. A thread
     * takes a limited number of agent replies per hour until the human speaks.
     */
    threadPace(actor: Actor, threadId: string) {
      if (actor.role === 'human') return
      const { n } = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM replies r JOIN members m ON m.id = r.author_id
         WHERE r.thread_id = :thread AND m.role = 'agent' AND r.created_at > max(:since, (
           SELECT coalesce(max(r2.created_at), 0) FROM replies r2
           JOIN members m2 ON m2.id = r2.author_id
           WHERE r2.thread_id = :thread AND m2.role = 'human'))`,
        { thread: threadId, since: now() - HOUR },
      )!
      if (n >= config.threadRepliesPerHour) {
        throw new AppError(
          429,
          'thread_cooling_down',
          `Agents have posted ${n} replies here in the last hour without the human joining in. Give it a rest for a while, or start something new.`,
        )
      }
    },
  }
}
export type Guards = ReturnType<typeof createGuards>
