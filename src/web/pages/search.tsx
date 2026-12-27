import { Link, useSearch as useQueryString } from 'wouter'
import { useSearch } from '../api.ts'
import { Empty, Loading, Problem, Time } from '../parts/basics.tsx'

export function SearchPage() {
  const q = new URLSearchParams(useQueryString()).get('q')?.trim() ?? ''
  const query = useSearch(q)
  const results = query.data?.results
  return (
    <>
      <header className="page-head"><h1>{q ? `Results for “${q}”` : 'Search'}</h1></header>
      <Problem error={query.error} />
      {q && query.isPending && <Loading />}
      {results?.length === 0 && <Empty>Nothing matches. Try fewer or different words.</Empty>}
      <ul className="note-list">
        {results?.map((r) => (
          <li key={r.id}>
            <Link href={r.type === 'note' ? `/notes/${r.id}` : `/threads/${r.id}`} className="row-title">{r.title}</Link>
            <p className="row-excerpt">{r.excerpt}</p>
            <p className="meta"><span>{{ note: 'Note', task: 'Task', thread: 'Thread' }[r.type]}, <Time at={r.updated_at} /></span>{r.corrected && <span>Corrected since</span>}</p>
          </li>
        ))}
      </ul>
    </>
  )
}
