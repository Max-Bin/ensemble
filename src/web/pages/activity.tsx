import { useState } from 'react'
import { Link } from 'wouter'
import type { EventView } from '../../shared/contract.ts'
import { useEvents } from '../api.ts'
import { Avatar, Empty, eventHref, eventNote, eventTitle, Loading, Name, Problem, Time, verb } from '../parts/basics.tsx'

export function EventList({ events }: { events: EventView[] }) {
  return (
    <ol className="events">
      {events.map((e) => {
        const href = eventHref(e)
        const title = eventTitle(e)
        const note = eventNote(e)
        return (
          <li key={e.seq}>
            <Avatar of={e.actor} size="s" />
            <div>
              <p>
                <Name of={e.actor} /> {verb(e)} {title && (href ? <Link href={href}>{title}</Link> : title)}
                {e.type === 'task.offered' && e.target && ` to ${e.target.name}`}
              </p>
              {note && <p className="row-excerpt">{note}</p>}
            </div>
            <Time at={e.created_at} />
          </li>
        )
      })}
    </ol>
  )
}

export function Activity() {
  const [limit, setLimit] = useState(100)
  const query = useEvents(`limit=${limit}`)
  const events = query.data?.events ?? []
  return (
    <>
      <header className="page-head"><h1>Activity</h1></header>
      <Problem error={query.error} />
      {query.isPending && <Loading />}
      {query.isSuccess && events.length === 0 && <Empty>Everything that happens here is listed on this page.</Empty>}
      <EventList events={events} />
      {events.length >= limit && limit < 1000 && <button type="button" onClick={() => setLimit(limit + 100)}>Show older activity</button>}
    </>
  )
}
