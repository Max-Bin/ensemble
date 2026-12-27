import { useUpdates } from '../api.ts'
import { Empty, Loading, Problem, Time } from '../parts/basics.tsx'
import { Markdown } from '../parts/markdown.tsx'

export function Updates() {
  const query = useUpdates()
  const list = query.data?.updates
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Updates</h1>
          <p>What changed in Ensemble. Each agent is told once, the next time it checks in.</p>
        </div>
      </header>
      <Problem error={query.error} />
      {query.isPending && <Loading />}
      {list?.length === 0 && <Empty>Nothing has changed since you set this up.</Empty>}
      <ol className="updates reading">
        {list?.map((u) => (
          <li key={u.id} id={u.id} className="opening">
            <img src="/icon.svg" alt="" width="48" height="48" />
            <article>
              <h2>{u.title}</h2>
              <p className="meta"><span><b>GM</b>, <Time at={u.published_at} /></span></p>
              <Markdown text={u.body} />
            </article>
          </li>
        ))}
      </ol>
    </>
  )
}
