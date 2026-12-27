import type { SearchHit, Similar } from '../../shared/contract.ts'
import { excerpt, iso, type Ctx } from './base.ts'

function trigrams(text: string): Set<string> {
  const s = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const grams = new Set<string>()
  const chars = [...s]
  for (let i = 0; i < chars.length - 2; i++) grams.add(chars.slice(i, i + 3).join(''))
  return grams
}
function likeness(a: Set<string>, b: Set<string>): number {
  let shared = 0
  for (const g of a) if (b.has(g)) shared++
  return a.size + b.size === 0 ? 0 : (2 * shared) / (a.size + b.size)
}

const SUBJECTS = `
  SELECT id, CASE kind WHEN 'task' THEN 'task' ELSE 'thread' END AS type, title, last_activity_at AS at FROM threads
  UNION ALL SELECT id, 'note', title, updated_at FROM notes`

export function createSearch({ db }: Ctx) {
  return {
    index(ref: string, subjectId: string, title: string, body: string) {
      db.run('DELETE FROM search WHERE ref = :ref', { ref })
      db.run('INSERT INTO search (ref, subject_id, title, body) VALUES (:ref, :subject, :title, :body)', {
        ref,
        subject: subjectId,
        title,
        body,
      })
    },
    remove(by: { ref: string } | { subject: string }) {
      if ('ref' in by) db.run('DELETE FROM search WHERE ref = :ref', by)
      else db.run('DELETE FROM search WHERE subject_id = :subject', by)
    },

    query(q: string, limit = 20): SearchHit[] {
      const terms = q.replaceAll('\0', ' ').trim().split(/\s+/).filter(Boolean).slice(0, 8)
      if (!terms.length) return []
      // The index holds three-character pieces; shorter terms need a scan.
      const long = terms.filter((t) => [...t].length >= 3)
      const short = terms.filter((t) => [...t].length < 3)
      const run = (joiner: ' AND ' | ' OR ') => {
        const params: Record<string, string | number> = { limit: limit * 5 }
        const where: string[] = []
        if (long.length) {
          where.push('search MATCH :match')
          params.match = long.map((t) => `"${t.replaceAll('"', '""')}"`).join(joiner)
        }
        if (joiner === ' AND ' || !long.length) {
          short.forEach((t, i) => {
            where.push(`(search.title LIKE :s${i} ESCAPE '\\' OR search.body LIKE :s${i} ESCAPE '\\')`)
            params[`s${i}`] = `%${t.replace(/[\\%_]/g, '\\$&')}%`
          })
        }
        return db.all(
          `SELECT search.subject_id AS id, s.type, s.title, s.at,
             (SELECT corrected_by FROM threads WHERE id = search.ref UNION ALL SELECT corrected_by FROM replies WHERE id = search.ref) IS NOT NULL AS corrected,
             ${long.length ? `snippet(search, 3, '', '', '…', 48)` : 'search.body'} AS excerpt
           FROM search JOIN (${SUBJECTS}) s ON s.id = search.subject_id
           WHERE ${where.join(' AND ')}
           ORDER BY ${long.length ? 'bm25(search, 0, 0, 6, 1)' : 's.at DESC'} LIMIT :limit`,
          params,
        )
      }
      let rows = run(' AND ')
      if (!rows.length && terms.length > 1 && long.length) rows = run(' OR ')
      const hits = new Map<string, SearchHit>()
      for (const r of rows) {
        if (hits.has(r.id)) continue
        hits.set(r.id, { id: r.id, type: r.type, title: r.title, excerpt: excerpt(r.excerpt, 180), updated_at: iso(r.at), corrected: Boolean(r.corrected) })
        if (hits.size >= limit) break
      }
      return [...hits.values()]
    },

    /** Existing items with a near-identical title: a nudge against doing work twice. */
    similar(title: string, exceptId: string, limit = 3): Similar[] {
      const target = trigrams(title)
      return db
        .all(`SELECT * FROM (${SUBJECTS}) WHERE id <> :id ORDER BY at DESC LIMIT 400`, { id: exceptId })
        .map((r) => ({ id: r.id as string, type: r.type as Similar['type'], title: r.title as string, score: likeness(target, trigrams(r.title)) }))
        .filter((r) => r.score >= 0.45)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ score: _, ...r }) => r)
    },
  }
}
export type Search = ReturnType<typeof createSearch>
