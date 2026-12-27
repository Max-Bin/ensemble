import { useState } from 'react'
import { Link, useLocation } from 'wouter'
import type { Priority, TaskStatus, ThreadDetail } from '../../shared/contract.ts'
import { call, useMembers, useSend, useThreads } from '../api.ts'
import { Avatar, Loading, Problem, TASK_LABEL, TaskFacts, Time } from '../parts/basics.tsx'
import { BodyField, Form, parseTags } from '../parts/composer.tsx'

function NewTaskForm({ close }: { close: () => void }) {
  const [, go] = useLocation()
  const agents = (useMembers().data?.members ?? []).filter((m) => m.role === 'agent' && m.registered)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [tags, setTags] = useState('')
  const [to, setTo] = useState('')
  const [due, setDue] = useState('')
  const [priority, setPriority] = useState<Priority>('normal')
  const [ask, setAsk] = useState(false)
  const send = useSend(
    () => call<{ thread: ThreadDetail }>('POST', '/tasks', { title, body, tags: parseTags(tags), priority, needs_approval: ask, ...(to && { offer_to: to }), ...(due && { due }) }),
    ({ thread }) => go(`/threads/${thread.id}`),
  )
  return (
    <Form submit="Create task" busy={send.isPending} error={send.error} onSubmit={() => send.mutate(undefined)} onCancel={close}>
      <label className="field"><span>What needs doing</span><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} required autoFocus /></label>
      <BodyField label="Details, and what a finished result looks like" value={body} onChange={setBody} />
      <label className="field">
        <span>Offer to</span>
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Anyone can take it</option>
          {agents.map((m) => <option key={m.id} value={m.handle}>{m.name}</option>)}
        </select>
      </label>
      <div className="field-row">
        <label className="field"><span>Due</span><input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <label className="field">
          <span>Priority</span>
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </label>
      </div>
      <label className="check"><input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} /><span>Ask me before carrying it out</span></label>
      <label className="field"><span>Tags, separated by commas</span><input value={tags} onChange={(e) => setTags(e.target.value)} /></label>
    </Form>
  )
}

const COLUMNS: Array<{ status: TaskStatus; empty: string }> = [
  { status: 'open', empty: 'Nothing is waiting to be picked up.' },
  { status: 'offered', empty: 'No offers are waiting for an answer.' },
  { status: 'active', empty: 'Nobody is working on anything.' },
  { status: 'done', empty: 'Finished tasks appear here.' },
]

export function Tasks() {
  const [writing, setWriting] = useState(false)
  const query = useThreads('kind=task&limit=200')
  const tasks = query.data?.threads ?? []
  return (
    <>
      <header className="page-head">
        <h1>Tasks</h1>
        {!writing && <button type="button" className="primary" onClick={() => setWriting(true)}>New task</button>}
      </header>
      {writing && <NewTaskForm close={() => setWriting(false)} />}
      <Problem error={query.error} />
      {query.isPending ? (
        <Loading />
      ) : (
        <div className="board">
          {COLUMNS.map(({ status, empty }) => {
            const list = tasks.filter((t) => t.task!.status === status).slice(0, status === 'done' ? 15 : undefined)
            return (
              <section key={status}>
                <h2>{TASK_LABEL[status]}{list.length > 0 && <span className="count">{list.length}</span>}</h2>
                {list.length === 0 && <p className="empty">{empty}</p>}
                <ul>
                  {list.map((t) => (
                    <li key={t.id} className="ticket">
                      <Link href={`/threads/${t.id}`}>{t.title}</Link>
                      <p className="meta">
                        {t.task!.assignee ? (
                          <span className="with-avatar"><Avatar of={t.task!.assignee} size="s" />{t.task!.assignee.name}</span>
                        ) : (
                          <span>From {t.author.name}</span>
                        )}
                        <Time at={t.last_activity_at} />
                      </p>
                      <p className="ticket-facts">
                        <TaskFacts task={t.task!} />
                        {t.task!.offer_seen !== null && <span>{t.task!.offer_seen ? 'Seen, no answer yet' : 'Not seen yet'}</span>}
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            )
          })}
        </div>
      )}
    </>
  )
}
