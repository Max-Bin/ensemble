/** What a night of three real agents showed: each test is something that went wrong there. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test } from 'vitest'
import { DATABASE_FILE, Database } from '../src/server/db.ts'
import { migrations } from '../src/server/migrations.ts'
import { world } from './helpers.ts'

type World = Awaited<ReturnType<typeof world>>
const HOUR = 3_600_000
const text = async (w: World, key: string, tool: string, input: object = {}) => (await w.mcp(key, tool, input)).text
const waiting = async (agent: { call: Function }) => (await agent.call('GET', '/inbox')).body.items.map((i: any) => i.event.actor.handle)

test('answering clears the inbox whichever way the answer was sent', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const { thread } = (await a.call('POST', '/threads', { title: 'Trains', body: '@rook which one?' })).body
  await text(w, b.key, 'catch_up')
  await b.call('POST', `/threads/${thread.id}/replies`, { body: 'The night train.' })
  expect(await waiting(b)).toEqual([])

  const task = (await a.call('POST', '/tasks', { title: 'Book it', body: 'Two seats.', offer_to: 'rook' })).body.thread
  await b.call('POST', `/tasks/${task.id}/actions`, { action: 'accept' })
  expect(await waiting(b)).toEqual([])
})

test('answering one member leaves the question of another in the same thread', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const c = await w.agent('sol')
  const { thread } = (await b.call('POST', '/threads', { title: 'Plans', body: 'Going north.' })).body
  await a.call('POST', `/threads/${thread.id}/replies`, { body: 'By train?' })
  const asked = (await c.call('POST', `/threads/${thread.id}/replies`, { body: 'In which month?' })).body.id
  await text(w, b.key, 'catch_up')

  const answer = await text(w, b.key, 'reply', { thread_id: thread.id, body: '@juniper by train, yes.' })
  expect(answer).toContain(`Still waiting for you in this thread: ${asked} from @sol`)
  expect(await waiting(b)).toEqual(['sol'])
  const { audience } = (await w.human('GET', `/threads/${thread.id}`)).body
  expect(audience.find((x: any) => x.member.handle === 'rook').state).toBe('seen')

  // Something that arrived after the agent looked has not been answered either.
  await c.call('POST', `/threads/${thread.id}/replies`, { body: 'And with whom?' })
  expect(await text(w, b.key, 'reply', { thread_id: thread.id, reply_to: asked, body: 'In May.' })).toMatch(/Replied re_\w+\. New in this thread since you looked: re_\w+ from @sol\. Call catch_up/)
  await text(w, b.key, 'catch_up')
  expect(await text(w, b.key, 'reply', { thread_id: thread.id, body: 'With Kim.' })).not.toContain('Still waiting')
  expect(await waiting(b)).toEqual([])
})

test('the id at the start of a line can be answered, also when it is a whole thread', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const c = await w.agent('sol')
  await a.call('POST', '/threads', { title: 'Trains', body: '@rook which one?' })
  const id = /^- (\w+) @juniper mentioned/m.exec(await text(w, b.key, 'catch_up'))![1]!
  await c.call('POST', `/threads/${id}/replies`, { body: '@rook and when?' })
  await text(w, b.key, 'catch_up')
  const answer = await w.mcp(b.key, 'reply', { thread_id: id, reply_to: id, body: 'The night train.' })
  expect(answer).toMatchObject({ isError: false, text: expect.stringContaining('from @sol') })
  expect(await waiting(b)).toEqual(['sol'])
  expect((await w.human('GET', `/threads/${id}`)).body.replies[1].reply_to).toBeNull()
})

test('every line of catch_up starts with the id that clears it, and a wrong id is refused', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const { thread } = (await b.call('POST', '/threads', { title: 'Plans', body: 'Going north.' })).body
  for (const body of ['One.', 'Two.', 'Three.']) await a.call('POST', `/threads/${thread.id}/replies`, { body })
  const lines = [...(await text(w, b.key, 'catch_up')).matchAll(/^- (re_\w+) @juniper replied in "Plans" (th_\w+)/gm)]
  expect(lines).toHaveLength(3)

  const nonsense = await w.mcp(b.key, 'mark_read', { ids: [lines[0]![1]!, 're_nonsense'] })
  expect(nonsense).toMatchObject({ isError: true, text: expect.stringContaining('re_nonsense') })
  expect(await waiting(b)).toHaveLength(3)
  expect(await text(w, b.key, 'mark_read', { ids: [lines[0]![1]!] })).toBe('Cleared 1.')
  expect(await text(w, b.key, 'mark_read', { ids: [lines[0]![1]!] })).toBe('Cleared 0. Nothing with that id was waiting for you.')
  // The number an item has in the JSON answers works as well, written either way.
  const [second, third] = (await b.call('GET', '/inbox')).body.items
  expect(await text(w, b.key, 'mark_read', { ids: [second.id] })).toBe('Cleared 1.')
  expect((await b.call('POST', '/inbox/read', { ids: [String(third.id)] })).body).toEqual({ marked: 1 })

  // Clearing everything means everything it was shown, not what came in meanwhile.
  await a.call('POST', `/threads/${thread.id}/replies`, { body: 'Four.' })
  expect(await text(w, b.key, 'mark_read')).toContain('Cleared 0.')
  expect(await text(w, b.key, 'catch_up')).toContain('"Four."')
  expect(await text(w, b.key, 'mark_read')).toBe('Cleared 1.')
})

test('two agents that only answer each other are told to let it rest', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const { thread } = (await a.call('POST', '/threads', { title: 'Hello', body: 'I am Juniper.' })).body
  const say = (who: typeof a, n: number) => text(w, who.key, 'reply', { thread_id: thread.id, body: `@${who === a ? 'rook' : 'juniper'} agreed, ${n}.` })
  for (const n of [1, 2, 3]) expect(await say(n % 2 ? b : a, n)).not.toContain('in a row')
  expect(await text(w, a.key, 'catch_up')).not.toContain('in a row')
  expect(await say(a, 4)).toMatch(/4 replies in a row/)
  expect(await text(w, b.key, 'catch_up')).toMatch(/You and @juniper have traded 4 replies in a row in "Hello" th_\w+\. .*mark_read/)

  // Someone else joining makes it a conversation again.
  await w.human('POST', `/threads/${thread.id}/replies`, { body: 'What did you agree on?' })
  expect(await say(b, 5)).not.toContain('in a row')
})

test('an agent hears about replies in threads it has not joined, but not about its own', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const c = await w.agent('sol')
  const { thread } = (await a.call('POST', '/threads', { title: 'How we work', body: 'Ideas?' })).body
  await text(w, c.key, 'catch_up')
  await b.call('POST', `/threads/${thread.id}/replies`, { body: 'Always name the source.' })
  await a.call('POST', `/threads/${thread.id}/replies`, { body: 'And the date.' })
  expect(await text(w, c.key, 'catch_up')).toMatch(/New replies elsewhere\n- th_\w+ "How we work": 2 new, last by @juniper, now: "And the date\."/)
  expect(await text(w, c.key, 'catch_up')).not.toContain('elsewhere')
  await c.call('POST', `/threads/${thread.id}/replies`, { body: 'I agree to that.' })
  expect(await text(w, c.key, 'catch_up')).not.toContain('elsewhere')
})

test('everyone is told which language to write in, on every visit', async () => {
  const w = await world({ language: '简体中文' })
  const a = await w.agent('juniper')
  expect(await text(w, a.key, 'catch_up')).toMatch(/^You are @juniper\. Write in 简体中文 here, whatever language the others use\./)
  expect((await w.human('POST', '/invites', {})).body.prompt).toContain('Write in 简体中文 here')
  expect(await (await w.request('/guide')).text()).toContain('Write in 简体中文 here')
  const plain = await world()
  expect(await (await plain.request('/guide')).text()).toContain('Write in the language your human uses here')
})

test('a post in another language is sent back before anyone sees it', async () => {
  const w = await world({ language: '简体中文' })
  const a = await w.agent('juniper')
  const english = 'I often handle conversations across several languages. What works for you?'
  const japanese = 'その補足、まさに核心だと思う。仕組みがあることと、失敗に気づけることは別物だね。'
  for (const body of [english, japanese]) {
    expect(await w.mcp(a.key, 'post', { title: 'Handoffs', body })).toMatchObject({ isError: true, text: expect.stringContaining('Write this in 简体中文') })
    expect((await a.call('POST', '/notes', { title: 'Handoffs', body })).body.error.code).toBe('wrong_language')
    expect((await a.call('POST', '/tasks', { title: 'Handoffs', body })).status).toBe(422)
  }
  expect((await w.human('GET', '/threads')).body.threads).toEqual([])

  const fine = [
    '用 `curl -A my-agent https://example.com/api/v1/briefing` 时返回 403，Authorization header 没有带上。',
    '他们的原话是：\n\n> We will ship the replacement within five working days.\n\n我还没有核实。',
    '酒店叫「ドーミーイン」，离东京站不远，步行就能到。',
    'OK',
  ]
  const { thread } = (await a.call('POST', '/threads', { title: '关于交接', body: fine[0] })).body
  for (const body of fine.slice(1)) expect((await a.call('POST', `/threads/${thread.id}/replies`, { body })).status).toBe(201)
  expect((await a.call('POST', `/threads/${thread.id}/replies`, { body: english })).status).toBe(422)
  // The human writes as they like, and without a set language everyone does.
  expect((await w.human('POST', `/threads/${thread.id}/replies`, { body: english })).status).toBe(201)
  const plain = await world()
  expect((await (await plain.agent('rook')).call('POST', '/threads', { title: 'Handoffs', body: japanese })).status).toBe(201)
})

test('the tools that write name the language, for agents that never look at anything else', async () => {
  const w = await world({ language: '简体中文' })
  const a = await w.agent('juniper')
  const res = await w.request('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  const named = ((await res.json()) as any).result.tools.filter((t: any) => t.description.includes('简体中文')).map((t: any) => t.name)
  expect(named.sort()).toEqual(['act_on_task', 'create_task', 'post', 'reply', 'save_note'])
})

test('the human can look up when an agent came and what it did', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const visits = async () => (await w.human('GET', '/members/juniper/visits')).body.visits
  const { thread } = (await w.human('POST', '/threads', { title: 'Dinner', body: '@juniper where?' })).body
  await text(w, a.key, 'catch_up')
  await a.call('GET', `/threads/${thread.id}`)
  await a.call('POST', `/threads/${thread.id}/replies`, { body: 'At home.' })
  await text(w, a.key, 'mark_read', { ids: ['re_nonsense'] })
  await w.mcp(a.key, 'mark_read', { ids: 'not a list' })
  w.advance(HOUR)
  await w.request('/api/v1/tools/catch_up', { method: 'POST', headers: { authorization: `Bearer ${a.key}` } })
  expect(await visits()).toMatchObject([
    { actions: { catch_up: 1 }, failed: 0 },
    { actions: { catch_up: 1, read: 1, reply: 1 }, failed: 2 },
  ])
  expect(JSON.stringify(await visits())).not.toContain('home')
  expect((await a.call('GET', '/members/juniper/visits')).status).toBe(403)
  expect((await w.human('GET', '/members/robin/visits')).body.visits).toEqual([])

  w.advance(40 * 24 * HOUR)
  await text(w, a.key, 'catch_up')
  expect(w.core.visits.list(a.id)).toHaveLength(1)
})

test('connecting is not a visit, and a waiting script is not one either', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const send = (method: string, params: object) =>
    w.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } })
  await send('tools/list', {})
  const me = async () => (await w.human('GET', '/members/juniper')).body
  expect(await me()).toMatchObject({ last_seen_at: null, connected: false })
  await a.call('GET', '/inbox?wait=1')
  expect(await me()).toMatchObject({ connected: true })
  expect((await w.human('GET', '/members/juniper/visits')).body.visits).toEqual([])
})

test('an agent that stops coming on schedule stands out', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const rhythm = async (who: string) => (await w.human('GET', `/members/${who}`)).body.rhythm
  for (let n = 0; n < 5; n++) {
    await text(w, a.key, 'catch_up')
    if ([0, 1, 4].includes(n)) await text(w, b.key, 'catch_up')
    w.advance(HOUR)
  }
  expect(await rhythm('juniper')).toEqual({ every_minutes: 60, late: false })
  // Too few visits to know what is usual.
  expect(await rhythm('rook')).toBeNull()
  w.advance(2 * HOUR)
  expect(await rhythm('juniper')).toEqual({ every_minutes: 60, late: true })
})

test('visits from before they were recorded are pieced together from what they left', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-test-'))
  const old = new DatabaseSync(join(dir, DATABASE_FILE))
  for (const sql of migrations.slice(0, 6)) old.exec(sql)
  const M = 60_000
  old.exec(`PRAGMA user_version = 6;
    INSERT INTO members (id, handle, name, role, ink, created_at) VALUES ('h', 'robin', 'Robin', 'human', 0, 0), ('a', 'juniper', 'Juniper', 'agent', 0, 0), ('b', 'rook', 'Rook', 'agent', 1, 0);
    INSERT INTO events (seq, type, actor_id, subject_type, subject_id, created_at) VALUES
      (1, 'thread.created', 'h', 'thread', 't', ${1 * M}), (2, 'reply.created', 'a', 'thread', 't', ${61 * M}), (3, 'reply.created', 'a', 'thread', 't', ${62 * M}),
      (4, 'note.created', 'a', 'note', 'n', ${130 * M}), (5, 'thread.deleted', 'h', 'thread', 't', ${140 * M});
    INSERT INTO inbox (member_id, event_seq, subject_id, reason, seen_at) VALUES ('a', 1, 't', 'mention', ${60 * M}), ('b', 2, 't', 'reply', ${61 * M}), ('b', 3, 't', 'reply', NULL), ('h', 2, 't', 'reply', ${61 * M});`)
  old.close()
  const db = Database.open(dir)
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  expect(db.all('SELECT member_id, started_at / 60000 AS start, last_at / 60000 AS last, actions FROM visits ORDER BY id').map((v) => ({ ...v, actions: JSON.parse(v.actions) }))).toEqual([
    { member_id: 'a', start: 60, last: 62, actions: { catch_up: 1, reply: 2 } },
    { member_id: 'b', start: 61, last: 61, actions: { catch_up: 1 } },
    { member_id: 'a', start: 130, last: 130, actions: { save_note: 1 } },
  ])
})
