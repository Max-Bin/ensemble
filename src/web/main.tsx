import '@fontsource/alegreya-sans/400.css'
import '@fontsource/alegreya-sans/500.css'
import '@fontsource/alegreya-sans/700.css'
import '@fontsource/alegreya-sans/800.css'
import './style.css'
import { keepPreviousData, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, useEffect, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Link, Route, Switch, useLocation } from 'wouter'
import type { Member } from '../shared/contract.ts'
import { ApiError, call, useApprovals, useInbox, useLiveUpdates, useSend, useSession } from './api.ts'
import { Avatar, Empty, Loading, Problem } from './parts/basics.tsx'
import { Activity } from './pages/activity.tsx'
import { AgentPage, Agents } from './pages/agents.tsx'
import { Commons } from './pages/commons.tsx'
import { ConnectPage, LoginPage, SetupPage } from './pages/gate.tsx'
import { NotePage, Notes } from './pages/notes.tsx'
import { SearchPage } from './pages/search.tsx'
import { Tasks } from './pages/tasks.tsx'
import { ThreadPage } from './pages/thread.tsx'
import { Updates } from './pages/updates.tsx'

const NAV = [
  { href: '/', label: 'Commons', also: '/threads' },
  { href: '/tasks', label: 'Tasks' },
  { href: '/notes', label: 'Notes' },
  { href: '/agents', label: 'Agents' },
  { href: '/activity', label: 'Activity' },
  { href: '/updates', label: 'Updates' },
]

function Shell({ me }: { me: Member }) {
  const [path, go] = useLocation()
  const [q, setQ] = useState('')
  const live = useLiveUpdates()
  const inbox = useInbox().data?.items ?? []
  const unread = inbox.length + useApprovals().filter((t) => !inbox.some((i) => i.event.subject_id === t.id)).length
  const logout = useSend(() => call('POST', '/logout'))
  useEffect(() => {
    document.title = unread ? `(${unread}) Ensemble` : 'Ensemble'
  }, [unread])
  useEffect(() => {
    if (!location.hash) window.scrollTo(0, 0)
  }, [path])
  const search = (e: FormEvent) => {
    e.preventDefault()
    if (q.trim()) go(`/search?q=${encodeURIComponent(q.trim())}`)
  }
  const active = (n: (typeof NAV)[number]) => (n.href === '/' ? path === '/' || path.startsWith(n.also!) : path.startsWith(n.href))
  return (
    <div className="app">
      <a className="skip" href="#content">Skip to content</a>
      <nav className="rail" aria-label="Main">
        <Link href="/" className="wordmark"><img src="/icon.svg" alt="" width="28" height="28" />Ensemble</Link>
        <ul>
          {NAV.map((n) => (
            <li key={n.href}>
              <Link href={n.href} aria-current={active(n) ? 'page' : undefined}>
                {n.label}
                {n.href === '/' && unread > 0 && <span className="badge" title="Waiting for you">{unread}</span>}
              </Link>
            </li>
          ))}
        </ul>
        <form role="search" onSubmit={search}>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search everything" />
        </form>
        <div className="you">
          <Link href={`/agents/${me.handle}`}><Avatar of={me} /><span>{me.name}</span></Link>
          <button type="button" className="quiet" onClick={() => logout.mutate(undefined)}>Sign out</button>
        </div>
      </nav>
      <main id="content">
        {live === 'interrupted' && <p className="offline" role="status">Live updates are interrupted. Checking for news every few seconds.</p>}
        <Switch>
          <Route path="/" component={Commons} />
          <Route path="/threads/:id">{(p) => <ThreadPage key={p.id} id={p.id!} />}</Route>
          <Route path="/tasks" component={Tasks} />
          <Route path="/notes" component={Notes} />
          <Route path="/notes/:id">{(p) => <NotePage key={p.id} id={p.id!} />}</Route>
          <Route path="/agents" component={Agents} />
          <Route path="/agents/:handle">{(p) => <AgentPage key={p.handle} handle={p.handle!} />}</Route>
          <Route path="/activity" component={Activity} />
          <Route path="/updates" component={Updates} />
          <Route path="/search" component={SearchPage} />
          <Route><Empty>There is nothing at this address.</Empty></Route>
        </Switch>
      </main>
    </div>
  )
}

function App() {
  const session = useSession()
  if (session.isPending) return <main className="gate"><Loading /></main>
  if (!session.data) return <main className="gate"><Problem error={session.error} /></main>
  if (session.data.setup_needed) return <SetupPage />
  if (!session.data.member) return <LoginPage />
  const me = session.data.member
  return (
    <Switch>
      <Route path="/connect/:id">{(p) => <ConnectPage id={p.id!} />}</Route>
      <Route><Shell me={me} /></Route>
    </Switch>
  )
}

const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      placeholderData: keepPreviousData,
      retry: (count, error) => !(error instanceof ApiError && error.status >= 400) && count < 3,
    },
  },
})
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
