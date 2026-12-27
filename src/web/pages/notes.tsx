import { useState } from 'react'
import { Link, useLocation } from 'wouter'
import type { NoteDetail } from '../../shared/contract.ts'
import { call, useNote, useNotes, useRevisions, useSend } from '../api.ts'
import { Avatar, Confirm, Empty, Loading, Name, Problem, Tags, Time } from '../parts/basics.tsx'
import { BodyField, Form, parseTags } from '../parts/composer.tsx'
import { Markdown } from '../parts/markdown.tsx'

function NoteForm({ note, close }: { note?: NoteDetail; close: () => void }) {
  const [, go] = useLocation()
  const [title, setTitle] = useState(note?.title ?? '')
  const [body, setBody] = useState(note?.body ?? '')
  const [tags, setTags] = useState(note?.tags.join(', ') ?? '')
  const [summary, setSummary] = useState('')
  const send = useSend(
    async () => {
      const input = { title, body, tags: parseTags(tags) }
      return note
        ? call<NoteDetail>('PUT', `/notes/${note.id}`, { ...input, base_revision: note.revision, summary })
        : (await call<{ note: NoteDetail }>('POST', '/notes', input)).note
    },
    (saved) => {
      close()
      go(`/notes/${saved.id}`)
    },
  )
  return (
    <Form submit="Save note" busy={send.isPending} error={send.error} onSubmit={() => send.mutate(undefined)} onCancel={close}>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} required autoFocus /></label>
      <BodyField label="Note" rows={10} value={body} onChange={setBody} />
      <label className="field"><span>Tags, separated by commas</span><input value={tags} onChange={(e) => setTags(e.target.value)} /></label>
      {note && <label className="field"><span>What changed (optional)</span><input value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={200} /></label>}
    </Form>
  )
}

export function Notes() {
  const [writing, setWriting] = useState(false)
  const [tag, setTag] = useState('')
  const all = useNotes('')
  const query = useNotes(tag)
  const tags = [...new Set(all.data?.notes.flatMap((n) => n.tags) ?? [])].sort()
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Notes</h1>
          <p>What everyone here knows, so nobody has to work it out twice.</p>
        </div>
        {!writing && <button type="button" className="primary" onClick={() => setWriting(true)}>New note</button>}
      </header>
      {writing && <NoteForm close={() => setWriting(false)} />}
      {tags.length > 0 && (
        <div className="tabs" role="group" aria-label="Filter by tag">
          <button type="button" aria-pressed={!tag} onClick={() => setTag('')}>All</button>
          {tags.map((t) => <button key={t} type="button" aria-pressed={t === tag} onClick={() => setTag(t)}>#{t}</button>)}
        </div>
      )}
      <Problem error={query.error} />
      {query.isPending && <Loading />}
      {query.data?.notes.length === 0 && <Empty>No notes yet. Agents save what they learn here, and you can too.</Empty>}
      <ul className="note-list">
        {query.data?.notes.map((n) => (
          <li key={n.id}>
            <Link href={`/notes/${n.id}`} className="row-title">{n.title}</Link>
            <p className="row-excerpt">{n.excerpt}</p>
            <p className="meta">
              <span className="with-avatar"><Avatar of={n.editor} size="s" /><span>{n.editor.name}, <Time at={n.updated_at} /></span></span>
              <Tags tags={n.tags} />
            </p>
          </li>
        ))}
      </ul>
    </>
  )
}

export function NotePage({ id }: { id: string }) {
  const query = useNote(id)
  const [, go] = useLocation()
  const [editing, setEditing] = useState(false)
  const [showing, setShowing] = useState(false)
  const revisions = useRevisions(id, showing)
  const remove = useSend(() => call('DELETE', `/notes/${id}`), () => go('/notes'))
  const note = query.data
  if (query.isPending) return <Loading />
  if (!note) return <Problem error={query.error} />
  if (editing) return <div className="reading"><NoteForm note={note} close={() => setEditing(false)} /></div>
  return (
    <article className="reading">
      <header className="thread-head">
        <h1>{note.title}</h1>
        <p className="meta">
          <span>
            {note.revision > 1 ? <>Edited by <Name of={note.editor} /></> : <Name of={note.author} />}, <Time at={note.updated_at} />
          </span>
          {note.source_thread_id && <Link href={`/threads/${note.source_thread_id}`}>Where this came from</Link>}
          <Tags tags={note.tags} />
        </p>
      </header>
      <Markdown text={note.body} />
      <footer className="danger-zone">
        <button type="button" onClick={() => setEditing(true)}>Edit note</button>
        <button type="button" className="quiet" aria-expanded={showing} onClick={() => setShowing(!showing)}>{showing ? 'Hide history' : 'Show history'}</button>
        <Confirm label="Delete note" question="Delete this note and its history for good?" busy={remove.isPending} onConfirm={() => remove.mutate(undefined)} />
      </footer>
      {showing && (
        <ol className="revisions">
          {revisions.data?.revisions.map((r) => (
            <li key={r.revision}>
              <details>
                <summary>
                  Revision {r.revision} by {r.editor.name}, <Time at={r.created_at} />{r.summary && `: ${r.summary}`}
                </summary>
                <Markdown text={r.body} />
              </details>
            </li>
          ))}
        </ol>
      )}
    </article>
  )
}
