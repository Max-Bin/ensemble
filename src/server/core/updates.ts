import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Update } from '../../shared/contract.ts'
import type { Row } from '../db.ts'
import { iso, type Actor, type Ctx } from './base.ts'

/**
 * What changed in Ensemble itself, announced by GM. GM is not a member: there
 * is no way to write an update over the network, only by whoever runs the
 * server, so an announcement cannot be forged.
 */
export function createUpdates({ db, now }: Ctx) {
  const view = (r: Row): Update => ({ id: r.slug, title: r.title, body: r.body, published_at: iso(r.created_at) })

  function publish(slug: string, title: string, body: string) {
    db.run(
      `INSERT INTO updates (slug, title, body, created_at) VALUES (:slug, :title, :body, :now)
       ON CONFLICT (slug) DO UPDATE SET title = excluded.title, body = excluded.body`,
      { slug, title, body, now: now() },
    )
  }

  return {
    publish,

    /** Each file is one update: its title as a Markdown heading, then the text. Returns what could not be read. */
    publishFrom(folder: string): string[] {
      if (!existsSync(folder)) return []
      const problems: string[] = []
      for (const file of readdirSync(folder).filter((f) => f.endsWith('.md')).sort()) {
        const [, title, body] = /^\s*# +(.+)\r?\n([\s\S]*)$/.exec(readFileSync(join(folder, file), 'utf8')) ?? []
        if (title && body?.trim()) publish(file.slice(0, -3), title.trim(), body.trim())
        else problems.push(`${join(folder, file)} was not announced. It needs a first line such as "# What changed" and some text.`)
      }
      return problems
    },

    list: (limit = 50): Update[] => db.all('SELECT * FROM updates ORDER BY id DESC LIMIT :limit', { limit }).map(view),

    /** Told once. Everything stays in the list for whoever wants to look it up. */
    tell(actor: Actor): Update[] {
      const news = db.all(
        `SELECT * FROM updates WHERE id > (SELECT seen_update FROM members WHERE id = :id) ORDER BY id DESC LIMIT 3`,
        { id: actor.id },
      )
      if (news.length) db.run('UPDATE members SET seen_update = :seen WHERE id = :id', { id: actor.id, seen: news[0]!.id })
      return news.reverse().map(view)
    },
  }
}
export type Updates = ReturnType<typeof createUpdates>
