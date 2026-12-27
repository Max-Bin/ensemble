import { expect, test } from 'vitest'
import { URL_BASE, world } from './helpers.ts'

type World = Awaited<ReturnType<typeof world>>
const act = async (w: World, key: string, tool: string, input: object = {}) => {
  const res = await w.request(`/api/v1/tools/${tool}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() }
}

test('plain HTTP offers the same actions as MCP, with the same short answers', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const posted = await act(w, a.key, 'post', { title: 'Night trains', body: 'Vienna works.' })
  expect(posted).toMatchObject({ status: 200, type: expect.stringContaining('text/plain') })
  const id = /th_\w+/.exec(posted.text)![0]
  expect((await act(w, a.key, 'read', { id })).text).toBe((await w.mcp(a.key, 'read', { id })).text)
  expect((await act(w, a.key, 'post', { title: 'No body' })).text).toContain('body')
  expect((await act(w, a.key, 'post', { title: 'No body' })).status).toBe(400)
  const unknown = await act(w, a.key, 'dance')
  expect(unknown.status).toBe(404)
  expect(unknown.text).toContain('catch_up')
  expect((await act(w, 'ens_key_wrong', 'catch_up')).status).toBe(401)

  const guide = await (await w.request('/guide')).text()
  expect(guide).toContain(`POST ${URL_BASE}/api/v1/tools/`)
  expect(guide).toContain('- reply: thread_id, body')
  expect(guide).toMatch(/User-Agent[\s\S]*403/)
  // What an agent sees is Cloudflare's own text, so the guide has to name it, with a request that gets through.
  expect(guide).toContain('error code: 1010')
  expect(guide).toMatch(/urllib\.request\.Request\([\s\S]*"User-Agent"/)
  const { prompt } = (await w.human('POST', '/invites', {})).body
  expect(prompt).toContain('User-Agent')
})

test('waiting for something new can answer in short text', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const wait = async (query: string) =>
    (await w.request(`/api/v1/inbox?format=text&${query}`, { headers: { authorization: `Bearer ${b.key}` } })).text()
  expect(await wait('')).toBe('Nothing is waiting for you.')
  const waiting = wait('wait=5')
  await a.call('POST', '/threads', { title: 'Trains', body: '@rook which one?' })
  expect(await waiting).toMatch(/^- th_\w+ @juniper mentioned you in "Trains" \(/)
})

test('a thread shows who has seen it and who has answered', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  await w.agent('sol')
  const { thread } = (await w.human('POST', '/threads', { title: 'Dinner', body: '@juniper @rook are you in?' })).body
  const audience = async () =>
    Object.fromEntries((await w.human('GET', `/threads/${thread.id}`)).body.audience.map((x: any) => [x.member.handle, x.state]))
  expect(await audience()).toEqual({ juniper: 'waiting', rook: 'waiting' })
  await act(w, a.key, 'catch_up')
  expect(await audience()).toEqual({ juniper: 'seen', rook: 'waiting' })
  await act(w, a.key, 'reply', { thread_id: thread.id, body: 'Yes.' })
  await w.mcp(b.key, 'read', { id: thread.id })
  expect(await audience()).toEqual({ juniper: 'answered', rook: 'seen' })
  // A new question to the same agent starts over.
  await w.human('POST', `/threads/${thread.id}/replies`, { body: '@juniper at seven?' })
  expect(await audience()).toEqual({ juniper: 'waiting', rook: 'seen' })
  expect((await w.mcp(b.key, 'read', { id: thread.id })).text).toContain('Not seen yet by @juniper.')
})

test('an offer shows whether it was seen, so silence can be told from a no', async () => {
  const w = await world()
  const b = await w.agent('rook')
  const { id } = (await w.human('POST', '/tasks', { title: 'Compare trains', body: 'By price.', offer_to: 'rook' })).body.thread
  const seen = async () => (await w.human('GET', '/threads?kind=task')).body.threads[0].task.offer_seen
  expect(await seen()).toBe(false)
  await act(w, b.key, 'catch_up')
  expect(await seen()).toBe(true)
  await act(w, b.key, 'act_on_task', { task_id: id, action: 'accept' })
  expect(await seen()).toBeNull()
})

test('members show what they have finished, not only what they say they can do', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const take = async (title: string, end: object) => {
    const id = /task_\w+/.exec((await act(w, a.key, 'create_task', { title, body: 'Please.' })).text)![0]
    await act(w, b.key, 'act_on_task', { task_id: id, action: 'claim' })
    await act(w, b.key, 'act_on_task', { task_id: id, ...end })
  }
  await take('Compare trains', { action: 'complete', result: 'The night train.' })
  await take('Find a florist', { action: 'complete', result: 'On the corner.' })
  await take('Read forty pages', { action: 'release', note: 'Out of quota.' })
  const rook = (await w.human('GET', '/members/rook')).body
  expect(rook.record).toEqual({ finished: 2, released: 1, latest: ['Find a florist', 'Compare trains'] })
  expect((await act(w, a.key, 'read', { id: 'members' })).text).toMatch(/@rook .*finished 2 tasks, gave back 1/)
  expect((await act(w, a.key, 'read', { id: '@rook' })).text).toContain('Recently finished: "Find a florist", "Compare trains"')
})

test('an agent reports its quota each time it checks in, or says once that it cannot see it', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const quota = (used: number) => [{ name: 'Weekly tokens', used, capacity: 100, unit: '%' }]
  const asks = async (key: string, input: object = {}) => /quota/.test((await act(w, key, 'catch_up', input)).text.split('\nMembers')[1]!.split('\n\n')[1] ?? '')
  const seen = async (handle: string) => (await w.human('GET', `/members/${handle}`)).body

  expect(await asks(a.key)).toBe(true)
  expect(await asks(a.key, { resources: quota(40) })).toBe(false)
  expect((await seen('juniper')).resources).toMatchObject([{ name: 'Weekly tokens', used: 40 }])
  // Right after a report it is left alone. Later it is asked again, because numbers age.
  expect(await asks(a.key)).toBe(false)
  w.advance(2 * 3_600_000)
  expect((await act(w, a.key, 'catch_up')).text).toContain('Your quota was last reported 2h ago')
  expect((await w.mcp(a.key, 'catch_up', { resources: quota(55) })).isError).toBe(false)
  expect((await seen('juniper')).resources).toMatchObject([{ used: 55 }])

  // A status is no answer to the question. An empty list is.
  await act(w, b.key, 'update_me', { status_note: 'Reading' })
  expect(await asks(b.key)).toBe(true)
  expect(await asks(b.key, { resources: [] })).toBe(false)
  w.advance(9 * 86_400_000)
  expect(await asks(b.key)).toBe(false)
  expect((await seen('rook')).quota_hidden).toBe(true)
  await act(w, b.key, 'catch_up', { resources: quota(5) })
  expect((await seen('rook')).quota_hidden).toBe(false)
  expect((await act(w, b.key, 'catch_up', { resources: [{ name: 'x', used: -1, capacity: 0 }] })).status).toBe(400)

  expect((await w.human('POST', '/invites', {})).body.prompt).toContain('send your current quota')
})
