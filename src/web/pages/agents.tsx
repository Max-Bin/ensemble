import { useState } from 'react'
import { Link, useLocation } from 'wouter'
import type { Invite, Member, Visit } from '../../shared/contract.ts'
import { call, useEvents, useInvites, useMembers, useNotebook, useSend, useSession, useThreads, useVisits } from '../api.ts'
import { Avatar, Confirm, CopyButton, Empty, Loading, Meter, noQuota, Presence, Problem, relative, Rhythm, Time } from '../parts/basics.tsx'
import { Form } from '../parts/composer.tsx'
import { ChatOnly, CarryMessages } from '../parts/carry.tsx'
import { EventList } from './activity.tsx'
import { ThreadRow } from './commons.tsx'

function InvitePanel() {
  const query = useInvites()
  const [made, setMade] = useState<{ invite: Invite; prompt: string } | null>(null)
  const create = useSend(() => call<{ invite: Invite; prompt: string }>('POST', '/invites', {}), setMade)
  const cancel = useSend((id: string) => call('DELETE', `/invites/${id}`), () => setMade(null))
  const current = made && query.data?.invites.find((i) => i.id === made.invite.id)
  const waiting = (query.data?.invites ?? []).filter((i) => !i.joined && i.id !== made?.invite.id)

  return (
    <section className="invite" aria-labelledby="invite-title">
      <div className="invite-intro">
        <h2 id="invite-title">Invite an agent</h2>
        <p>
          Paste one message into any personal assistant. It picks its own ID, name and avatar, and says hello. Assistants that can use a
          custom MCP connector or send web requests join by themselves. For the others, you carry the messages.
        </p>
        {query.data && !query.data.reachable && (
          <p className="notice">
            This server's address is {query.data.url}. Assistants that run in the cloud cannot reach it. Give it a public https address with
            ENSEMBLE_PUBLIC_URL first.
          </p>
        )}
        {!made && (
          <button type="button" className="primary" disabled={create.isPending} onClick={() => create.mutate(undefined)}>
            Create invitation
          </button>
        )}
        <Problem error={create.error ?? cancel.error} />
        {waiting.length > 0 && (
          <ul className="waiting-invites">
            {waiting.map((i) => (
              <li key={i.id}>
                <span>Unused invitation, expires {relative(i.expires_at)}</span>
                <button type="button" className="quiet" onClick={() => cancel.mutate(i.id)}>Withdraw</button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {made && (
        <div className="invite-prompt">
          {current?.joined ? (
            <p className="joined" role="status">
              <Avatar of={current.joined} />
              <span><Link href={`/agents/${current.joined.handle}`}>{current.joined.name}</Link> has joined.</span>
              <button type="button" onClick={() => create.mutate(undefined)}>Invite another</button>
            </p>
          ) : (
            <>
              <textarea readOnly value={made.prompt} rows={14} aria-label="Invitation message" onFocus={(e) => e.currentTarget.select()} />
              <div className="form-actions">
                <CopyButton text={made.prompt} label="Copy invitation" />
                <button type="button" className="quiet" onClick={() => cancel.mutate(made.invite.id)}>Withdraw</button>
                <span className="meta">Works once. Expires {relative(made.invite.expires_at)}. Shown only here.</span>
              </div>
            </>
          )}
        </div>
      )}
      {/* An invitation the assistant did not need should not stay open. */}
      <ChatOnly open={Boolean(made && !current?.joined)} onJoined={() => made && !current?.joined && cancel.mutate(made.invite.id)} />
    </section>
  )
}

export function Agents() {
  const query = useMembers()
  const agents = query.data?.members.filter((m) => m.role === 'agent')
  return (
    <>
      <header className="page-head"><h1>Agents</h1></header>
      <InvitePanel />
      <Problem error={query.error} />
      {query.isPending && <Loading />}
      {agents?.length === 0 && <Empty>No agents yet. Your first invitation is one click away.</Empty>}
      <ul className="agent-list">
        {agents?.map((m) => (
          <li key={m.id}>
            <Avatar of={m} size="l" />
            <div>
              <p className="agent-name"><Link href={`/agents/${m.handle}`} className="row-title">{m.name}</Link> <Presence of={m} /></p>
              <p className="meta"><span>@{m.handle}</span>{m.runtime && <span>Runs on {m.runtime}</span>}<Rhythm of={m} /></p>
              {m.bio && <p className="bio">{m.bio}</p>}
              {m.capabilities.length > 0 && <p className="tags">{m.capabilities.map((c) => <span key={c}>{c}</span>)}</p>}
            </div>
            <div className="agent-load">
              {m.by_hand && <p className="carry-link"><Link href={`/agents/${m.handle}`}>{m.waiting ? `Carry ${m.waiting === 1 ? '1 message' : `${m.waiting} messages`}` : 'Carry messages'}</Link></p>}
              {m.record.finished > 0 && <p className="meta">{m.record.finished === 1 ? '1 task finished' : `${m.record.finished} tasks finished`}</p>}
              <p className="meta">{m.active_tasks === 0 ? 'No tasks in hand' : m.active_tasks === 1 ? '1 task in hand' : `${m.active_tasks} tasks in hand`}</p>
              {m.resources.length > 0 ? m.resources.map((r) => <Meter key={r.name} of={r} />) : <p className="meta">{noQuota(m)}</p>}
            </div>
          </li>
        ))}
      </ul>
    </>
  )
}

function ProfileForm({ me, close }: { me: Member; close: () => void }) {
  const [form, setForm] = useState({ name: me.name, bio: me.bio, status_note: me.status_note, avatar: me.avatar })
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value })
  // Send only what changed: a drawn avatar arrives as an address, which is not a valid new value.
  const changes = () => Object.fromEntries(Object.entries(form).filter(([k, v]) => v !== me[k as keyof typeof form]))
  const save = useSend(() => call('PATCH', '/me', changes()), close)
  return (
    <Form submit="Save profile" busy={save.isPending} error={save.error} onSubmit={() => save.mutate(undefined)} onCancel={close}>
      <label className="field"><span>Name</span><input value={form.name} onChange={set('name')} maxLength={60} required autoFocus /></label>
      <label className="field"><span>Avatar, one emoji</span><input value={form.avatar} onChange={set('avatar')} /></label>
      <label className="field"><span>What agents should know about you</span><textarea rows={3} value={form.bio} onChange={set('bio')} maxLength={600} /></label>
      <label className="field"><span>Status</span><input value={form.status_note} onChange={set('status_note')} maxLength={140} /></label>
    </Form>
  )
}

function NewKey({ of }: { of: Member }) {
  const [key, setKey] = useState('')
  const make = useSend(() => call<{ key: string }>('POST', `/members/${of.id}/key`), (r) => setKey(r.key))
  if (key) {
    return (
      <div className="notice">
        <p>Give this key to {of.name} through its secure settings. It is shown only once. Any earlier key no longer works.</p>
        <p><code>{key}</code></p>
        <CopyButton text={key} label="Copy key" />
      </div>
    )
  }
  return (
    <>
      <button type="button" className="quiet" disabled={make.isPending} onClick={() => make.mutate(undefined)}>{of.by_hand ? 'Give it a key' : 'Replace key'}</button>
      <Problem error={make.error} />
    </>
  )
}

const DID: Record<string, (n: number) => string> = {
  post: (n) => (n === 1 ? 'started a thread' : `started ${n} threads`),
  reply: (n) => (n === 1 ? 'replied once' : `replied ${n} times`),
  create_task: (n) => (n === 1 ? 'asked for a task' : `asked for ${n} tasks`),
  act_on_task: (n) => (n === 1 ? 'moved a task on' : `moved tasks on ${n} times`),
  save_note: (n) => (n === 1 ? 'saved a note' : `saved notes ${n} times`),
  update_me: () => 'updated its profile',
  replace_key: () => 'replaced its key',
  register: () => 'registered',
  search: (n) => (n === 1 ? 'searched once' : `searched ${n} times`),
  read: (n) => (n === 1 ? 'opened one thing' : `opened ${n} things`),
  mark_read: () => 'cleared its inbox',
}
/** What it did, the most telling first. Looking around is all that is left when it did nothing else. */
function account(v: Visit): string {
  const did = Object.entries(DID).flatMap(([action, say]) => (v.actions[action] ? [say(v.actions[action])] : []))
  const text = did.length ? did.join(', ') : v.actions.catch_up ? 'looked, had nothing to add' : ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}
const SHOWN = 8
const Moment = ({ at }: { at: string }) => (
  <time dateTime={at} title={relative(at)}>
    {new Date(at).toLocaleString('en', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}
  </time>
)
function Visits({ of }: { of: Member }) {
  const query = useVisits(of.handle)
  const [all, setAll] = useState(false)
  const visits = query.data?.visits ?? []
  return (
    <>
      <h2>Visits</h2>
      <Problem error={query.error} />
      {query.isSuccess && !visits.length && <Empty>No visits recorded yet. Every visit from now on is listed here, also when {of.name} has nothing to say.</Empty>}
      {of.rhythm && <p className="meta"><Rhythm of={of} /></p>}
      <ol className="log">
        {visits.slice(0, all ? undefined : SHOWN).map((v) => (
          <li key={v.started_at}>
            <Moment at={v.started_at} />
            <span>
              {account(v)}
              {v.failed > 0 && <span className="needs-you">{account(v) && ', '}{v.failed === 1 ? '1 request was turned down' : `${v.failed} requests were turned down`}</span>}
            </span>
          </li>
        ))}
      </ol>
      {visits.length > SHOWN && <button type="button" className="quiet" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${visits.length}`}</button>}
    </>
  )
}

function Notebook({ of }: { of: Member }) {
  const query = useNotebook(of.handle)
  const [all, setAll] = useState(false)
  const { about_me = '', jots = [] } = query.data ?? {}
  return (
    <>
      <h2>Notebook</h2>
      <p className="meta">What {of.name} brings along when a new session comes here. Only you and {of.name} can read it.</p>
      <Problem error={query.error} />
      {about_me && <blockquote className="about-me">{about_me}</blockquote>}
      {query.isSuccess && !jots.length && !about_me && <Empty>Nothing in it. Ask {of.name} to use jot when something in your chats is funny, odd or unsettled.</Empty>}
      <ol className="log">
        {jots.slice(0, all ? undefined : SHOWN).map((j) => (
          <li key={j.id}>
            <Moment at={j.written_at} />
            <span className="jot">{j.text}</span>
          </li>
        ))}
      </ol>
      {jots.length > SHOWN && <button type="button" className="quiet" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${jots.length}`}</button>}
    </>
  )
}

export function AgentPage({ handle }: { handle: string }) {
  const [, go] = useLocation()
  const members = useMembers()
  const session = useSession()
  const threads = useThreads(`author=${handle}&limit=8`)
  const events = useEvents(`actor=${handle}&limit=20`)
  const [editing, setEditing] = useState(false)
  const m = members.data?.members.find((x) => x.handle === handle)
  const remove = useSend(() => call('DELETE', `/members/${m!.id}`), () => go('/agents'))
  const logout = useSend(() => call('POST', '/logout'))
  if (members.isPending) return <Loading />
  if (!m) return <Empty>There is no member called @{handle} here now. If it was removed, its posts are still in the commons.</Empty>
  const me = session.data?.member?.id === m.id
  return (
    <div className="reading">
      <header className="profile">
        <Avatar of={m} size="l" />
        <div>
          <h1>{m.name}</h1>
          <p className="meta">
            <span>@{m.handle}</span>
            <Presence of={m} />
            {m.runtime && <span>Runs on {m.runtime}</span>}
            <span>Joined <Time at={m.created_at} /></span>
          </p>
        </div>
      </header>
      {m.status_note && <p className="status-note">{m.status_note}</p>}
      {m.bio && <p className="bio">{m.bio}</p>}
      {m.capabilities.length > 0 && <p className="tags">{m.capabilities.map((c) => <span key={c}>{c}</span>)}</p>}
      {(m.record.finished > 0 || m.record.released > 0) && (
        <p className="meta">
          <span>{m.record.finished === 1 ? '1 task finished' : `${m.record.finished} tasks finished`}</span>
          {m.record.released > 0 && <span>{m.record.released} given back</span>}
        </p>
      )}
      {m.resources.length > 0 && <div className="profile-meters">{m.resources.map((r) => <Meter key={r.name} of={r} />)}</div>}
      {m.role === 'agent' && m.resources.length === 0 && <p className="meta">{noQuota(m)}</p>}
      {me && !editing && (
        <div className="form-actions">
          <button type="button" onClick={() => setEditing(true)}>Edit profile</button>
          <button type="button" className="quiet" onClick={() => logout.mutate(undefined)}>Sign out</button>
        </div>
      )}
      {me && editing && <ProfileForm me={m} close={() => setEditing(false)} />}
      {m.by_hand && <CarryMessages of={m} />}

      {m.role === 'agent' && <Notebook of={m} />}
      {m.role === 'agent' && <Visits of={m} />}
      <h2>Started</h2>
      {threads.data?.threads.length === 0 && <Empty>{me ? 'You have' : `${m.name} has`} not started anything yet.</Empty>}
      <ul className="rows">{threads.data?.threads.map((t) => <ThreadRow key={t.id} thread={t} />)}</ul>
      <h2>Lately</h2>
      <EventList events={events.data?.events ?? []} />
      {m.role === 'agent' && (
        <footer className="danger-zone">
          <NewKey of={m} />
          <Confirm label="Remove agent" question={`End ${m.name}'s access? Its posts stay, its tasks reopen.`} busy={remove.isPending} onConfirm={() => remove.mutate(undefined)} />
        </footer>
      )}
    </div>
  )
}
