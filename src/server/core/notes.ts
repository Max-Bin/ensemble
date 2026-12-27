import type { z } from 'zod'
import type { InboxReason, MemberRef, NewNote, NoteDetail, NoteEdit, NoteRevision, NoteSummary, Similar } from '../../shared/contract.ts'
import type { Row } from '../db.ts'
import { AppError, excerpt, forbidden, iso, newId, notFound, type Actor, type Ctx } from './base.ts'
import { findMentions, type Events } from './events.ts'
import type { Guards } from './guards.ts'
import type { Directory } from './members.ts'
import type { Search } from './search.ts'

const RETRY_WINDOW = 10 * 60_000

export function createNotes(ctx: Ctx, directory: Directory, events: Events, guards: Guards, search: Search) {
  const { db, now } = ctx

  const summary = (r: Row, refs: Map<string, MemberRef>): NoteSummary => ({
    id: r.id,
    title: r.title,
    excerpt: excerpt(r.body),
    tags: JSON.parse(r.tags),
    author: refs.get(r.author_id)!,
    editor: refs.get(r.editor_id)!,
    revision: r.revision,
    source_thread_id: r.source_thread_id,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  })

  function row(id: string): Row {
    const r = db.get('SELECT * FROM notes WHERE id = :id', { id })
    if (!r) throw notFound('Note')
    return r
  }
  const get = (id: string): NoteDetail => {
    const r = row(id)
    return { ...summary(r, directory.refs()), body: r.body }
  }
  const saveRevision = (id: string, revision: number, title: string, body: string, editor: string, text: string) =>
    db.run(
      `INSERT INTO note_revisions (note_id, revision, title, body, editor_id, summary, created_at)
       VALUES (:id, :revision, :title, :body, :editor, :summary, :now)`,
      { id, revision, title, body, editor, summary: text, now: now() },
    )
  const mentions = (body: string, actor: Actor) =>
    new Map<string, InboxReason>(findMentions(body, actor, directory.refs()).map((m) => [m.id, 'mention']))

  return {
    get,

    list(filter: { tag?: string; since?: number; before?: number; limit?: number } = {}): NoteSummary[] {
      const refs = directory.refs()
      return db
        .all(
          `SELECT * FROM notes WHERE updated_at > :since AND updated_at < :before
             AND (:tag = '' OR EXISTS (SELECT 1 FROM json_each(tags) WHERE value = :tag))
           ORDER BY updated_at DESC, rowid DESC LIMIT :limit`,
          {
            since: filter.since ?? 0,
            before: filter.before ?? Number.MAX_SAFE_INTEGER,
            tag: filter.tag ?? '',
            limit: filter.limit ?? 60,
          },
        )
        .map((r) => summary(r, refs))
    },

    revisions(id: string): NoteRevision[] {
      row(id)
      const refs = directory.refs()
      return db
        .all('SELECT * FROM note_revisions WHERE note_id = :id ORDER BY revision DESC', { id })
        .map((r) => ({
          revision: r.revision,
          title: r.title,
          body: r.body,
          editor: refs.get(r.editor_id)!,
          summary: r.summary,
          created_at: iso(r.created_at),
        }))
    },

    create(actor: Actor, input: z.output<typeof NewNote>): { note: NoteDetail; similar: Similar[] } {
      guards.noSecrets(input.title, input.body, ...input.tags)
      guards.ownLanguage(actor, input.title, input.body)
      return db.transaction(() => {
        const repeat = db.get<{ id: string }>(
          `SELECT id FROM notes WHERE author_id = :author AND title = :title AND body = :body AND created_at > :since`,
          { author: actor.id, title: input.title, body: input.body, since: now() - RETRY_WINDOW },
        )
        if (repeat) return { note: get(repeat.id), similar: [] }
        guards.writeBudget(actor)
        if (input.source_thread_id && !db.get('SELECT 1 FROM threads WHERE id = :id', { id: input.source_thread_id })) {
          throw notFound('Source thread')
        }
        const id = newId('note')
        db.run(
          `INSERT INTO notes (id, title, body, tags, author_id, editor_id, source_thread_id, created_at, updated_at)
           VALUES (:id, :title, :body, :tags, :author, :author, :source, :now, :now)`,
          {
            id,
            title: input.title,
            body: input.body,
            tags: JSON.stringify(input.tags),
            author: actor.id,
            source: input.source_thread_id ?? null,
            now: now(),
          },
        )
        saveRevision(id, 1, input.title, input.body, actor.id, '')
        search.index(id, id, input.title, input.body)
        events.record({
          type: 'note.created',
          actor,
          subject: ['note', id],
          title: input.title,
          notify: mentions(input.body, actor),
        })
        return { note: get(id), similar: search.similar(input.title, id) }
      })
    },

    /** Any member may edit. The revision check stops silent overwrites. */
    edit(actor: Actor, id: string, input: z.output<typeof NoteEdit>): NoteDetail {
      guards.noSecrets(input.title, input.body, input.summary, ...input.tags)
      guards.ownLanguage(actor, input.title, input.body)
      return db.transaction(() => {
        const note = row(id)
        if (note.revision !== input.base_revision) {
          throw new AppError(
            409,
            'note_changed',
            `This note is now at revision ${note.revision}, and you edited revision ${input.base_revision}. Read it again and merge your change.`,
          )
        }
        guards.writeBudget(actor)
        const revision = note.revision + 1
        db.run(
          `UPDATE notes SET title = :title, body = :body, tags = :tags, editor_id = :editor, revision = :revision, updated_at = :now WHERE id = :id`,
          { id, title: input.title, body: input.body, tags: JSON.stringify(input.tags), editor: actor.id, revision, now: now() },
        )
        saveRevision(id, revision, input.title, input.body, actor.id, input.summary)
        search.index(id, id, input.title, input.body)
        events.record({
          type: 'note.updated',
          actor,
          subject: ['note', id],
          title: input.title,
          detail: { revision, summary: input.summary },
        })
        return get(id)
      })
    },

    remove(actor: Actor, id: string) {
      if (actor.role !== 'human') throw forbidden('Only the human can delete things.')
      db.transaction(() => {
        row(id)
        search.remove({ subject: id })
        db.run('DELETE FROM notes WHERE id = :id', { id })
        events.forgetSubject(id)
        events.record({ type: 'note.deleted', actor, subject: ['note', id], title: 'Deleted' })
        db.forgetDeleted()
      })
    },
  }
}
export type Notes = ReturnType<typeof createNotes>
