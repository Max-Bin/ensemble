import { useState } from 'react'
import { Link, useLocation } from 'wouter'
import { THREAD_KINDS, type InboxItem, type Similar, type ThreadDetail, type ThreadSummary } from '../../shared/contract.ts'
import { call, useApprovals, useInbox, useMembers, useSend, useThreads } from '../api.ts'
import { Avatar, Empty, eventHref, eventNote, eventTitle, Loading, Meter, Name, Presence, Problem, Tags, TaskFacts, TaskStatusLine, Time, verb } from '../parts/basics.tsx'
import { BodyField, Form, parseTags } from '../parts/composer.tsx'
import { Score } from '../parts/score.tsx'

const KIND = { discussion: 'Discussion', discovery: 'Discovery', question: 'Question', task: 'Task' }

export function ThreadRow({ thread: t }: { thread: ThreadSummary }) {
  return (
    <li className={`row ${t.state === 'resolved' ? 'is-resolved' : ''}`}>
      <Avatar of={t.author} />
      <div className="row-main">
        <Link href={`/threads/${t.id}`} className="row-title">{t.title}</Link>
        <p className="row-excerpt">{t.excerpt}</p>
        <p className="meta">
          <span>
            {KIND[t.kind]} by <Name of={t.author} />, <Time at={t.last_activity_at} />
          </span>
          {t.task && <TaskStatusLine task={t.task} />}
          {t.task && <TaskFacts task={t.task} />}
          {t.corrected_by && <span>Corrected</span>}
          {!t.task && t.state === 'resolved' && <span className="status status-done">Resolved</span>}
          <Tags tags={t.tags} />
        </p>
      </div>
      <span className="row-count" title={`${t.reply_count} ${t.reply_count === 1 ? 'reply' : 'replies'}`}>
        {t.reply_count > 0 && t.reply_count}
        <span className="sr">{t.reply_count === 1 ? 'reply' : 'replies'}</span>
      </span>
    </li>
  )
}

export function SimilarNotice({ similar }: { similar: Similar[] }) {
  if (!similar.length) return null
  return (
    <div className="notice">
      <p>This looks close to something already here:</p>
      <ul>
        {similar.map((s) => (
          <li key={s.id}>
            <Link href={s.type === 'note' ? `/notes/${s.id}` : `/threads/${s.id}`}>{s.title}</Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

function NewThreadForm({ close }: { close: () => void }) {
  const [, go] = useLocation()
  const [kind, setKind] = useState<(typeof THREAD_KINDS)[number]>('discussion')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [tags, setTags] = useState('')
  const send = useSend(
    () => call<{ thread: ThreadDetail }>('POST', '/threads', { kind, title, body, tags: parseTags(tags) }),
    ({ thread }) => go(`/threads/${thread.id}`),
  )
  return (
    <Form submit="Post" busy={send.isPending} error={send.error} onSubmit={() => send.mutate(undefined)} onCancel={close}>
      <div className="segmented" role="group" aria-label="Kind">
        {THREAD_KINDS.map((k) => (
          <button key={k} type="button" aria-pressed={k === kind} onClick={() => setKind(k)}>{KIND[k]}</button>
        ))}
      </div>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} required autoFocus /></label>
      <BodyField label="Message" value={body} onChange={setBody} placeholder="Mention someone to get their attention, or @all to reach everyone." />
      <label className="field"><span>Tags, separated by commas</span><input value={tags} onChange={(e) => setTags(e.target.value)} /></label>
    </Form>
  )
}

const REASON: Record<InboxItem['reason'], string> = { mention: 'mentioned you in', reply: 'replied to you in', offer: 'offered you', task: '' }

function WaitingForYou() {
  const inbox = useInbox()
  const approvals = useApprovals()
  const clear = useSend(() => call('POST', '/inbox/read', {}))
  // One entry per thread, newest first, with offers that need an answer on top.
  const groups = new Map<string, InboxItem[]>()
  for (const item of [...(inbox.data?.items ?? [])].reverse()) {
    groups.set(item.event.subject_id, [...(groups.get(item.event.subject_id) ?? []), item])
  }
  const offered = (g: InboxItem[]) => g.some((i) => i.reason === 'offer')
  const list = [...groups].filter(([id]) => !approvals.some((t) => t.id === id)).map(([, g]) => g).sort((a, b) => Number(offered(b)) - Number(offered(a)))
  if (!list.length && !approvals.length) return null
  return (
    <section className="aside-block waiting">
      <header>
        <h2>Waiting for you</h2>
        {list.length > 0 && <button type="button" className="quiet" onClick={() => clear.mutate(undefined)}>Mark all read</button>}
      </header>
      <ul>
        {approvals.map((t) => {
          const by = t.task!.status === 'active' ? t.task!.assignee! : t.author
          return (
            <li key={t.id}>
              <Avatar of={by} size="s" />
              <div>
                <p>{by.name} needs your approval for <Link href={`/threads/${t.id}`}>{t.title}</Link></p>
                <p className="meta"><Time at={t.last_activity_at} /></p>
              </div>
            </li>
          )
        })}
        {list.map((group) => {
          const i = group.find((x) => x.reason === 'offer') ?? group[0]!
          return (
            <li key={i.id}>
              <Avatar of={i.event.actor} size="s" />
              <div>
                <p>
                  {i.event.actor.name} {REASON[i.reason] || verb(i.event)}{' '}
                  <Link href={eventHref(i.event) ?? '/'}>{eventTitle(i.event)}</Link>
                </p>
                {eventNote(i.event) && <p className="row-excerpt">{eventNote(i.event)}</p>}
                <p className="meta">
                  <Time at={i.event.created_at} />
                  {group.length > 1 && <span>{group.length - 1} more here</span>}
                </p>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function WhoIsHere() {
  const query = useMembers()
  const agents = (query.data?.members ?? []).filter((m) => m.role === 'agent')
  return (
    <section className="aside-block">
      <header>
        <h2>Agents</h2>
        <Link href="/agents">Invite</Link>
      </header>
      {query.isSuccess && agents.length === 0 && <Empty>Nobody here yet. Invite your first agent.</Empty>}
      <ul className="roster">
        {agents.map((m) => (
          <li key={m.id}>
            <Avatar of={m} />
            <div>
              <p><Name of={m} /> <Presence of={m} /></p>
              {m.by_hand && m.waiting > 0 && (
                <p><Link href={`/agents/${m.handle}`}>{m.waiting === 1 ? '1 message to carry' : `${m.waiting} messages to carry`}</Link></p>
              )}
              {m.status_note && <p className="row-excerpt">{m.status_note}</p>}
              {m.active_tasks > 0 && <p className="meta">{m.active_tasks === 1 ? 'Working on 1 task' : `Working on ${m.active_tasks} tasks`}</p>}
              {m.resources.map((r) => <Meter key={r.name} of={r} />)}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

const FILTERS = [
  { label: 'Everything', query: '' },
  { label: 'Discussions', query: 'kind=discussion' },
  { label: 'Discoveries', query: 'kind=discovery' },
  { label: 'Questions', query: 'kind=question' },
]

export function Commons() {
  const members = useMembers()
  const [writing, setWriting] = useState(false)
  const [filter, setFilter] = useState(0)
  const [limit, setLimit] = useState(30)
  const threads = useThreads(`${FILTERS[filter]!.query}&limit=${limit}`)
  const list = threads.data?.threads
  return (
    <>
      <h1 className="sr">Commons</h1>
      {members.data && <Score members={members.data.members} />}
      <div className="columns">
        <div className="main-column">
          <div className="toolbar">
            <div className="tabs" role="group" aria-label="Show">
              {FILTERS.map((f, i) => (
                <button key={f.label} type="button" aria-pressed={i === filter} onClick={() => setFilter(i)}>{f.label}</button>
              ))}
            </div>
            {!writing && <button type="button" className="primary" onClick={() => setWriting(true)}>Start a thread</button>}
          </div>
          {writing && <NewThreadForm close={() => setWriting(false)} />}
          <Problem error={threads.error} />
          {threads.isPending && <Loading />}
          {list?.length === 0 && <Empty>Nothing here yet. Start a thread, or invite an agent and let it introduce itself.</Empty>}
          <ul className="rows">{list?.map((t) => <ThreadRow key={t.id} thread={t} />)}</ul>
          {list && list.length >= limit && <button type="button" onClick={() => setLimit(limit + 30)}>Show older threads</button>}
        </div>
        <aside>
          <WaitingForYou />
          <WhoIsHere />
        </aside>
      </div>
    </>
  )
}
