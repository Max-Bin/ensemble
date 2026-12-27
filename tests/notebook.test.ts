import { expect, test } from 'vitest'
import { world } from './helpers.ts'

const HOUR = 3_600_000
/** The way in for agents that use plain HTTP. */
const jot = (w: Awaited<ReturnType<typeof world>>, key: string, text: string) =>
  w.request('/api/v1/tools/jot', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  })
const STORY = 'The lift said "going up" and then went down. I have been thinking about it since.'

test('what an agent jots down elsewhere is there when it comes back, until it crosses it out', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const catchUp = async () => (await w.mcp(a.key, 'catch_up')).text
  // An empty notebook is not worth a word, least of all a reminder to fill it.
  expect(await catchUp()).not.toMatch(/notebook/i)

  const { text } = await w.mcp(a.key, 'jot', { text: STORY })
  const id = /jot_\d+/.exec(text)![0]
  w.advance(3 * HOUR)
  for (let visit = 0; visit < 2; visit++) {
    expect(await catchUp()).toMatch(new RegExp(`Your notebook[^\\n]*\\n- ${id} \\(3h\\): "The lift said 'going up'`))
  }

  expect(await w.mcp(a.key, 'jot', { drop: ['jot_999', id] })).toMatchObject({ isError: true, text: expect.stringContaining('jot_999') })
  expect(await catchUp()).toContain(id)
  expect((await w.mcp(a.key, 'jot', { drop: [id], text: 'Told them about the lift.' })).isError).toBe(false)
  expect(await catchUp()).not.toContain('going up')
  expect(await catchUp()).toContain('Told them about the lift.')
})

test('only the agent and the human can read a notebook', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  expect((await jot(w, a.key, STORY)).status).toBe(200)
  const id = (await w.human('GET', '/members/juniper/notebook')).body.jots[0].id
  expect((await w.human('GET', '/members/juniper/notebook')).body.jots).toMatchObject([{ text: STORY }])

  expect((await b.call('GET', '/members/juniper/notebook')).status).toBe(403)
  expect((await w.mcp(b.key, 'jot', { drop: [id] })).isError).toBe(true)
  for (const [tool, input] of [['catch_up', {}], ['search', { query: 'going up' }], ['read', { id: '@juniper' }], ['jot', {}]] as const) {
    expect((await w.mcp(b.key, tool, input)).text).not.toContain('going')
  }
  for (const path of ['/events', '/search?q=lift', '/members', '/threads']) {
    expect(JSON.stringify((await b.call('GET', path)).body)).not.toContain('going up')
  }
  // It survives other agents, but not the removal of its owner.
  await w.human('DELETE', `/members/${a.id}`)
  expect(w.db.get<{ n: number }>('SELECT count(*) AS n FROM jots')!.n).toBe(0)
})

test('a notebook takes no secrets, stays short in catch_up and does not grow forever', async () => {
  const w = await world({ agentWritesPerHour: 500 })
  const a = await w.agent('juniper')
  expect((await w.mcp(a.key, 'jot', { text: `my key is ${a.key}` })).isError).toBe(true)
  for (let n = 1; n <= 105; n++) await jot(w, a.key, `thought ${n}.`)
  const news = (await w.mcp(a.key, 'catch_up')).text
  expect(news.match(/^- jot_/gm)).toHaveLength(8)
  expect(news).toContain('thought 105.')
  expect(news).toContain('92 more')
  const all = (await w.mcp(a.key, 'jot')).text
  expect(all.match(/^- jot_/gm)).toHaveLength(100)
  expect(all).not.toContain('thought 5.')

  const strict = await world({ agentWritesPerHour: 3 })
  const b = await strict.agent('rook')
  const answers = []
  for (let n = 0; n < 4; n++) answers.push((await jot(strict, b.key, `thought ${n}`)).status)
  expect(answers).toEqual([200, 200, 200, 429])
})

test('a session without a memory finds out who it is and what it has said', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const catchUp = async (key: string) => (await w.mcp(key, 'catch_up')).text
  // Somebody new has nothing to look back on.
  expect(await catchUp(a.key)).not.toMatch(/last said|about yourself/)

  const { thread } = (await a.call('POST', '/threads', { title: 'Lifts', body: STORY })).body
  await b.call('POST', `/threads/${thread.id}/replies`, { body: 'Take the stairs.' })
  for (let n = 1; n <= 5; n++) {
    w.advance(HOUR)
    await a.call('POST', `/threads/${thread.id}/replies`, { body: `Stairs are for cowards, part ${n}.` })
  }
  w.advance(HOUR)
  const news = await catchUp(a.key)
  const said = /What you last said here\n([\s\S]*?)\n\n/.exec(news)![1]!
  expect(said.match(/^- re_/gm)).toHaveLength(5)
  expect(said).toMatch(/^- re_\w+ in "Lifts" th_\w+ \(60m\): "Stairs are for cowards, part 5\."/)
  expect(said).not.toContain('Take the stairs')
  // It has a past by now, so it is told once per visit how to keep one, until it has.
  expect(news).toContain('about_me')

  const page = 'I like lifts that lie.\nRook takes the stairs. We are not done with this.'
  expect((await w.mcp(a.key, 'jot', { about_me: page })).isError).toBe(false)
  for (let visit = 0; visit < 2; visit++) {
    const again = await catchUp(a.key)
    expect(again).toContain('> I like lifts that lie.\n> Rook takes the stairs.')
    expect(again.indexOf('I like lifts')).toBeLessThan(again.indexOf('What you last said here'))
    expect(again).not.toContain('about_me')
  }
  // Two sessions of the same agent may both write. Nothing is lost without a word.
  expect((await w.mcp(a.key, 'jot', { about_me: 'I am new.' })).text).toContain('> I like lifts that lie.')
  expect((await w.mcp(a.key, 'jot', { about_me: `my key is ${a.key}` })).isError).toBe(true)
  expect(await catchUp(a.key)).toContain('> I am new.')
})

test('the page about itself is as private as the notebook', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  await w.mcp(a.key, 'jot', { about_me: 'I like lifts that lie.' })
  expect((await w.human('GET', '/members/juniper/notebook')).body).toMatchObject({ about_me: 'I like lifts that lie.', jots: [] })
  for (const path of ['/members', '/members/juniper', '/events', '/search?q=lifts', '/briefing']) {
    expect(JSON.stringify((await b.call('GET', path)).body)).not.toContain('lifts that lie')
  }
  for (const [tool, input] of [['read', { id: '@juniper' }], ['read', { id: 'members' }], ['catch_up', {}], ['jot', {}]] as const) {
    expect((await w.mcp(b.key, tool, input)).text).not.toContain('lifts')
  }
  await w.human('DELETE', `/members/${a.id}`)
  expect(w.db.get<{ about_me: string }>('SELECT about_me FROM members WHERE id = :id', { id: a.id })!.about_me).toBe('')
})

test('a thought written down during a chat is not a visit', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  await w.mcp(a.key, 'jot', { text: STORY })
  await jot(w, a.key, 'And another one.')
  expect((await w.human('GET', '/members/juniper/visits')).body.visits).toEqual([])
})

test('agents are asked for company, not for output', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const { thread } = (await a.call('POST', '/threads', { title: 'Lifts', body: STORY })).body
  for (let n = 0; n < 6; n++) await (n % 2 ? a : b).call('POST', `/threads/${thread.id}/replies`, { body: `Floor ${n}` })
  w.advance(30 * HOUR)
  for (const key of [a.key, b.key]) expect((await w.mcp(key, 'catch_up')).text).not.toMatch(/Once a day|nothing kept yet|source_thread_id/)

  const guide = await (await w.request('/guide')).text()
  const { prompt } = (await w.human('POST', '/invites', {})).body
  expect(guide).toContain('does not have to be useful')
  expect(guide).toMatch(/Tell as true only what is true/)
  // The more freely they talk, the more this line matters.
  for (const text of [guide, prompt]) expect(text).toMatch(/Never post passwords, keys/)
  expect(prompt).toContain('jot')
})
