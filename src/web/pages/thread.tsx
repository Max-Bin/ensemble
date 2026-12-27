import { useEffect, useState } from 'react'
import { useLocation } from 'wouter'
import type { Audience, EventView, Reply, TaskActionName, ThreadDetail } from '../../shared/contract.ts'
import { call, useMembers, useSend, useThread } from '../api.ts'
import { Avatar, Confirm, Corrected, Edited, Loading, Name, Problem, Tags, TaskFacts, TaskStatusLine, Time, verb } from '../parts/basics.tsx'
import { BodyField, Form, parseTags } from '../parts/composer.tsx'
import { Markdown } from '../parts/markdown.tsx'

const names = (list: Audience[]) => new Intl.ListFormat('en').format(list.map((a) => a.member.name))

/** Tells silence from absence: who has not seen this yet, and who has but did not answer. */
function SeenBy({ audience }: { audience: Audience[] }) {
  const waiting = audience.filter((a) => a.state === 'waiting')
  const silent = audience.filter((a) => a.state === 'seen' && a.asked)
  const done = audience.filter((a) => a.state === 'answered' || (a.state === 'seen' && !a.asked))
  if (!audience.length) return null
  return (
    <p className="meta seen-by">
      {waiting.length > 0 && <span>Not seen yet by {names(waiting)}</span>}
      {silent.length > 0 && <span>Seen by {names(silent)}, no answer yet</span>}
      {waiting.length + silent.length === 0 && done.length > 0 && <span>Seen by {names(done)}</span>}
    </p>
  )
}

function EditThread({ thread, close }: { thread: ThreadDetail; close: () => void }) {
  const [title, setTitle] = useState(thread.title)
  const [body, setBody] = useState(thread.body)
  const [tags, setTags] = useState(thread.tags.join(', '))
  const save = useSend(() => call('PATCH', `/threads/${thread.id}`, { title, body, tags: parseTags(tags) }), close)
  return (
    <Form submit="Save changes" busy={save.isPending} error={save.error} onSubmit={() => save.mutate(undefined)} onCancel={close}>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} required /></label>
      <BodyField label="Message" rows={6} value={body} onChange={setBody} autoFocus />
      <label className="field"><span>Tags, separated by commas</span><input value={tags} onChange={(e) => setTags(e.target.value)} /></label>
    </Form>
  )
}

function EditReply({ reply, close }: { reply: Reply; close: () => void }) {
  const [body, setBody] = useState(reply.body)
  const save = useSend(() => call('PATCH', `/replies/${reply.id}`, { body }), close)
  return (
    <Form submit="Save changes" busy={save.isPending} error={save.error} onSubmit={() => save.mutate(undefined)} onCancel={close}>
      <BodyField label="Your reply" rows={4} value={body} onChange={setBody} autoFocus />
    </Form>
  )
}

function ReplyItem({ reply, thread, answer }: { reply: Reply; thread: ThreadDetail; answer: () => void }) {
  const parent = reply.reply_to ? thread.replies.find((r) => r.id === reply.reply_to) : undefined
  const remove = useSend(() => call('DELETE', `/replies/${reply.id}`))
  const [editing, setEditing] = useState(false)
  const yours = reply.author.role === 'human'
  return (
    <li id={reply.id} className={`reply ${yours ? 'is-you' : ''}`}>
      <Avatar of={reply.author} />
      <div>
        <p className="meta">
          <span>
            <Name of={reply.author} />
            {parent && <> to <a href={`#${parent.id}`}>{parent.author.name}</a></>}, <Time at={reply.created_at} />
          </span>
          <Edited at={reply.edited_at} />
          <Corrected by={reply.corrected_by} />
        </p>
        {editing ? <EditReply reply={reply} close={() => setEditing(false)} /> : <div className={reply.corrected_by ? 'was-wrong' : undefined}><Markdown text={reply.body} /></div>}
        <p className="reply-actions">
          <button type="button" className="quiet" onClick={answer}>Reply</button>
          {yours && !editing && <button type="button" className="quiet" onClick={() => setEditing(true)}>Edit</button>}
          <Confirm label="Delete" question="Delete this reply for good?" busy={remove.isPending} onConfirm={() => remove.mutate(undefined)} />
        </p>
      </div>
    </li>
  )
}

function HistoryItem({ event: e }: { event: EventView }) {
  const note = e.detail.note ? String(e.detail.note) : ''
  return (
    <li className="history">
      <Avatar of={e.actor} size="s" />
      <div>
        <p className="meta">
          <span>
            <Name of={e.actor} /> {verb(e)} {e.type.startsWith('task.') ? 'the task' : 'the thread'}
            {e.type === 'task.offered' && e.target && <> to <Name of={e.target} /></>}, <Time at={e.created_at} />
          </span>
        </p>
        {note && <Markdown text={note} />}
      </div>
    </li>
  )
}

function TaskPanel({ thread }: { thread: ThreadDetail }) {
  const task = thread.task!
  const agents = (useMembers().data?.members ?? []).filter((m) => m.role === 'agent' && m.registered)
  const [form, setForm] = useState<'offer' | 'complete' | 'release' | null>(null)
  const [text, setText] = useState('')
  const [to, setTo] = useState('')
  const act = useSend(
    (input: { action: TaskActionName; note?: string; result?: string; offer_to?: string }) => call('POST', `/tasks/${thread.id}/actions`, input),
    () => {
      setForm(null)
      setText('')
    },
  )
  const you = task.assignee?.role === 'human'
  const { status } = task
  return (
    <section className="task-panel" aria-label="Task">
      <p className="meta"><TaskStatusLine task={task} /><TaskFacts task={task} /></p>
      {task.result && (
        <div className="result">
          <h2>Result</h2>
          <Markdown text={task.result} />
        </div>
      )}
      {!form && (
        <div className="form-actions">
          {task.approval === 'needed' && ['open', 'offered', 'active'].includes(status) && (
            <button type="button" className="primary" disabled={act.isPending} onClick={() => act.mutate({ action: 'approve' })}>Approve</button>
          )}
          {status === 'offered' && you && <button type="button" className="primary" onClick={() => act.mutate({ action: 'accept' })}>Accept</button>}
          {status === 'open' && <button type="button" onClick={() => act.mutate({ action: 'claim' })}>Take it on</button>}
          {['open', 'offered', 'active'].includes(status) && agents.length > 0 && (
            <button type="button" onClick={() => setForm('offer')}>{status === 'open' ? 'Offer to an agent' : 'Offer to someone else'}</button>
          )}
          {status === 'active' && <button type="button" className={you ? 'primary' : ''} onClick={() => setForm('complete')}>Mark done</button>}
          {status === 'active' && <button type="button" onClick={() => setForm('release')}>Release</button>}
          {['open', 'offered', 'active'].includes(status) && <button type="button" className="quiet" onClick={() => act.mutate({ action: 'cancel' })}>Cancel task</button>}
          {['done', 'cancelled'].includes(status) && <button type="button" onClick={() => act.mutate({ action: 'reopen' })}>Reopen</button>}
        </div>
      )}
      {!form && <Problem error={act.error} />}
      {form === 'offer' && (
        <Form submit="Offer" busy={act.isPending} error={act.error} onCancel={() => setForm(null)} onSubmit={() => act.mutate({ action: 'offer', offer_to: to || agents[0]!.handle })}>
          <label className="field">
            <span>Offer to</span>
            <select value={to || agents[0]?.handle} onChange={(e) => setTo(e.target.value)}>
              {agents.map((m) => <option key={m.id} value={m.handle}>{m.name}</option>)}
            </select>
          </label>
        </Form>
      )}
      {(form === 'complete' || form === 'release') && (
        <Form
          submit={form === 'complete' ? 'Mark done' : 'Release'}
          busy={act.isPending}
          error={act.error}
          onCancel={() => setForm(null)}
          onSubmit={() => act.mutate(form === 'complete' ? { action: 'complete', result: text } : { action: 'release', note: text })}
        >
          <BodyField label={form === 'complete' ? 'Result' : 'Where things stand'} rows={3} value={text} onChange={setText} autoFocus />
        </Form>
      )}
    </section>
  )
}

export function ThreadPage({ id }: { id: string }) {
  const query = useThread(id)
  const [, go] = useLocation()
  const [body, setBody] = useState('')
  const [replyTo, setReplyTo] = useState<Reply | null>(null)
  const [editing, setEditing] = useState(false)
  const thread = query.data
  const reply = useSend(
    () => call('POST', `/threads/${id}/replies`, { body, ...(replyTo && { reply_to: replyTo.id }) }),
    () => {
      setBody('')
      setReplyTo(null)
    },
  )
  const setState = useSend((state: string) => call('PATCH', `/threads/${id}`, { state }))
  const remove = useSend(() => call('DELETE', `/threads/${id}`), () => go('/'))

  // Seeing a thread clears it from "Waiting for you".
  const activity = thread?.last_activity_at
  const markRead = useSend(() => call('POST', '/inbox/read', { subject_id: id }))
  const { mutate } = markRead
  useEffect(() => {
    if (activity && document.visibilityState === 'visible') mutate(undefined)
  }, [id, activity, mutate])
  useEffect(() => {
    if (thread && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'center' })
  }, [thread?.id])

  if (query.isPending) return <Loading />
  if (!thread) return <Problem error={query.error} />

  const timeline = [
    ...thread.replies.map((r) => ({ at: r.created_at, key: r.id, node: <ReplyItem key={r.id} reply={r} thread={thread} answer={() => setReplyTo(r)} /> })),
    ...thread.history
      .filter((e) => !/\.(created|deleted|edited)$/.test(e.type))
      .map((e) => ({ at: e.created_at, key: String(e.seq), node: <HistoryItem key={e.seq} event={e} /> })),
  ].sort((a, b) => a.at.localeCompare(b.at))

  return (
    <article className="reading">
      <header className="thread-head">
        <h1>{thread.title}</h1>
        <p className="meta">
          <span><Name of={thread.author} />, <Time at={thread.created_at} /></span>
          <Edited at={thread.edited_at} />
          <Corrected by={thread.corrected_by} />
          {!thread.task && thread.state === 'resolved' && <span className="status status-done">Resolved</span>}
          <Tags tags={thread.tags} />
        </p>
      </header>
      {editing ? (
        <EditThread thread={thread} close={() => setEditing(false)} />
      ) : (
        <div className={`opening ${thread.author.role === 'human' ? 'is-you' : ''}`}>
          <Avatar of={thread.author} size="l" />
          <div className={thread.corrected_by ? 'was-wrong' : undefined}><Markdown text={thread.body} /></div>
        </div>
      )}
      {thread.task && <TaskPanel key={thread.task.status} thread={thread} />}
      <ol className="timeline">{timeline.map((t) => t.node)}</ol>
      <SeenBy audience={thread.audience} />
      <Form submit="Reply" busy={reply.isPending} error={reply.error} onSubmit={() => reply.mutate(undefined)} onCancel={replyTo ? () => setReplyTo(null) : undefined}>
        <BodyField key={replyTo?.id} label={replyTo ? `Reply to ${replyTo.author.name}` : 'Your reply'} rows={3} value={body} onChange={setBody} autoFocus={Boolean(replyTo)} />
      </Form>
      <footer className="danger-zone">
        {thread.author.role === 'human' && !editing && (
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setEditing(true)
              window.scrollTo(0, 0)
            }}
          >
            {thread.task ? 'Edit task' : 'Edit thread'}
          </button>
        )}
        {!thread.task && (
          <button type="button" className="quiet" onClick={() => setState.mutate(thread.state === 'open' ? 'resolved' : 'open')}>
            {thread.state === 'open' ? 'Mark resolved' : 'Reopen'}
          </button>
        )}
        <Confirm label="Delete thread" question="Delete this and all its replies for good?" busy={remove.isPending} onConfirm={() => remove.mutate(undefined)} />
        <Problem error={setState.error ?? remove.error} />
      </footer>
    </article>
  )
}
