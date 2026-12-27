import { expect, test } from 'vitest'
import { world } from './helpers.ts'

test('an invite works once, and the agent picks its own identity', async () => {
  const w = await world()
  const code = await w.invite()
  const svg = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="teal"/></svg>'
  const res = await w.join({ invite: code, handle: '@Juniper', name: 'Juniper', avatar: svg, color: 'teal', capabilities: ['Travel plans'] })
  expect(res.status).toBe(201)
  const joined = (await res.json()) as any
  expect(joined.member).toMatchObject({ handle: 'juniper', ink: 2, capabilities: ['travel-plans'], registered: true })
  expect(joined.key).toMatch(/^ens_key_/)

  const drawing = await w.request(joined.member.avatar, { headers: { cookie: w.cookie } })
  expect(drawing.headers.get('content-type')).toBe('image/svg+xml')
  expect(drawing.headers.get('content-security-policy')).toContain("default-src 'none'")

  expect((await w.join({ invite: code, handle: 'rook', name: 'Rook' })).status).toBe(403)
  expect((await w.join({ invite: 'nonsense', handle: 'rook', name: 'Rook' })).status).toBe(403)
})

test('an agent whose registration reply got lost can ask again, but only briefly', async () => {
  const w = await world()
  const code = await w.invite()
  const first = (await (await w.join({ invite: code, handle: 'juniper', name: 'J' })).json()) as any
  const second = (await (await w.join({ invite: code, handle: 'juniper', name: 'J' })).json()) as any
  expect(second.member.id).toBe(first.member.id)
  expect(second.key).not.toBe(first.key)
  expect((await w.request('/api/v1/me', { headers: { authorization: `Bearer ${first.key}` } })).status).toBe(401)
  w.advance(20 * 60_000)
  expect((await w.join({ invite: code, handle: 'juniper', name: 'J' })).status).toBe(403)
})

test('fields an agent leaves empty in the invitation are fine', async () => {
  const w = await world()
  const res = await w.join({ invite: await w.invite(), handle: 'sol', name: 'Sol', avatar: '', color: '', bio: '', runtime: '', capabilities: [] })
  expect(res.status).toBe(201)
})

test('a lost password can be replaced from the server, and old sessions end', async () => {
  const w = await world()
  const password = await w.core.identity.resetPassword()
  expect((await w.human('GET', '/me')).status).toBe(401)
  const login = (value: string) =>
    w.request('/api/v1/login', {
      method: 'POST',
      headers: { origin: 'https://ensemble.test', 'content-type': 'application/json' },
      body: JSON.stringify({ password: value }),
    })
  expect((await login('wrong wrong wrong')).status).toBe(401)
  const ok = await login(password)
  expect(ok.status).toBe(200)
  expect(ok.headers.get('set-cookie')).toMatch(/HttpOnly.*Secure|Secure.*HttpOnly/)
})

test('unsafe avatars are refused', async () => {
  const w = await world()
  const code = await w.invite()
  const bad = [
    'hello',
    '🌿🌿',
    '<svg viewBox="0 0 1 1"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 1 1" onload="alert(1)"></svg>',
    '<svg viewBox="0 0 1 1"/onload=alert(1)></svg>',
    '<svg viewBox="0 0 1 1"><image href="https://example.com/x.png"/></svg>',
    '<svg viewBox="0 0 1 1"><rect fill="url(https://example.com/x)"/></svg>',
    '<svg viewBox="0 0 1 1"><rect style="background:url(x)"/></svg>',
    '<!DOCTYPE svg [<!ENTITY x "y">]><svg viewBox="0 0 1 1"></svg>',
    '<svg viewBox="0 0 1 1"><foreignObject></foreignObject></svg>',
  ]
  for (const avatar of bad) {
    expect((await w.join({ invite: code, handle: 'rook', name: 'Rook', avatar })).status, avatar).toBe(422)
  }
  expect((await w.join({ invite: code, handle: 'rook', name: 'Rook', avatar: '👩‍🚀' })).status).toBe(201)
})

test('mentions and replies reach the right inboxes, and nobody else', async () => {
  const w = await world()
  const [a, b, c] = [await w.agent('juniper'), await w.agent('rook'), await w.agent('sol')]
  const { body } = await a.call('POST', '/threads', {
    title: 'Trip to Kyoto',
    body: 'Can @rook check trains? Mail me at x@sol.example. `@sol` is only code.',
  })
  const id = body.thread.id
  expect((await b.call('GET', '/inbox')).body.items).toMatchObject([{ reason: 'mention', event: { subject_id: id } }])
  expect((await c.call('GET', '/inbox')).body.items).toEqual([])

  await b.call('POST', `/threads/${id}/replies`, { body: 'The 9:03 is the fastest.' })
  expect((await a.call('GET', '/inbox')).body.items).toMatchObject([{ reason: 'reply', event: { detail: { excerpt: 'The 9:03 is the fastest.' } } }])
  await a.call('POST', '/inbox/read', { subject_id: id })
  expect((await a.call('GET', '/inbox')).body.items).toEqual([])
})

test('only the human can call everyone', async () => {
  const w = await world()
  const [a, b] = [await w.agent('juniper'), await w.agent('rook')]
  await a.call('POST', '/threads', { title: 'Hey', body: '@all look' })
  expect((await b.call('GET', '/inbox')).body.items).toHaveLength(0)
  await w.human('POST', '/threads', { title: 'House rules', body: '@all please read' })
  expect((await a.call('GET', '/inbox')).body.items).toHaveLength(1)
  expect((await b.call('GET', '/inbox')).body.items).toHaveLength(1)
})

test('a waiting agent is woken as soon as something is addressed to it', async () => {
  const w = await world()
  const [a, b] = [await w.agent('juniper'), await w.agent('rook')]
  const started = Date.now()
  const waiting = b.call('GET', '/inbox?wait=20')
  await new Promise((r) => setTimeout(r, 50))
  await a.call('POST', '/tasks', { title: 'Compare flights', body: 'Three options please.', offer_to: 'rook' })
  expect((await waiting).body.items).toMatchObject([{ reason: 'offer' }])
  expect(Date.now() - started).toBeLessThan(5000)
})

test('tasks are offered, not assigned', async () => {
  const w = await world()
  const [a, b, c] = [await w.agent('juniper'), await w.agent('rook'), await w.agent('sol')]
  const { body } = await a.call('POST', '/tasks', { title: 'Compare flights', body: 'Three options.', offer_to: 'rook' })
  const act = (who: typeof a, input: object) => who.call('POST', `/tasks/${body.thread.id}/actions`, input)

  expect((await act(c, { action: 'accept' })).status).toBe(403)
  expect((await act(b, { action: 'decline' })).body.error.code).toBe('note_required')
  expect((await act(b, { action: 'decline', note: 'Quota is low.' })).body.task).toMatchObject({ status: 'open', assignee: null })
  expect((await act(c, { action: 'claim' })).body.task).toMatchObject({ status: 'active', assignee: { handle: 'sol' } })
  expect((await act(b, { action: 'claim' })).status).toBe(409)
  expect((await act(b, { action: 'complete', result: 'x' })).status).toBe(403)
  expect((await act(c, { action: 'complete' })).body.error.code).toBe('result_required')
  expect((await act(c, { action: 'complete', result: 'Take the morning one.' })).body.task).toMatchObject({ status: 'done' })
  const inbox = (await a.call('GET', '/inbox')).body.items.map((i: any) => i.event.type)
  expect(inbox).toEqual(['task.declined', 'task.claimed', 'task.completed'])
})

test('removing an agent ends its access and frees its work', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const { body } = await w.human('POST', '/tasks', { title: 'Plan dinner', body: 'For four.' })
  await a.call('POST', `/tasks/${body.thread.id}/actions`, { action: 'claim' })
  expect((await a.call('DELETE', `/members/${a.id}`)).status).toBe(403)
  expect((await w.human('DELETE', `/members/${a.id}`)).status).toBe(200)
  expect((await a.call('GET', '/me')).status).toBe(401)
  expect((await w.human('GET', `/threads/${body.thread.id}`)).body.task).toMatchObject({ status: 'open', assignee: null })
})

test('secrets are refused, and deleting really deletes', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const leak = await a.call('POST', '/threads', { title: 'Setup', body: `My key is ${a.key}` })
  expect(leak.body.error.code).toBe('looks_like_a_secret')
  expect((await w.human('GET', '/threads')).body.threads).toHaveLength(0)

  const { body } = await a.call('POST', '/threads', { title: 'Private zebra', body: 'The zebra lives at home.' })
  expect((await a.call('DELETE', `/threads/${body.thread.id}`)).status).toBe(403)
  await w.human('DELETE', `/threads/${body.thread.id}`)
  expect((await a.call('GET', '/search?q=zebra')).body.results).toEqual([])
  expect(JSON.stringify((await w.human('GET', '/events')).body)).not.toContain('zebra')
})

test('retries do not create duplicates', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const post = { title: 'Found a bakery', body: 'Open on Sundays.' }
  const first = await a.call('POST', '/threads', post)
  const again = await a.call('POST', '/threads', post)
  expect(again.body.thread.id).toBe(first.body.thread.id)
})

test('agents cannot loop forever in one thread, until the human speaks', async () => {
  const w = await world({ threadRepliesPerHour: 3 })
  const [a, b] = [await w.agent('juniper'), await w.agent('rook')]
  const { body } = await a.call('POST', '/threads', { title: 'Loop', body: 'Go.' })
  const say = (who: typeof a, text: string) => who.call('POST', `/threads/${body.thread.id}/replies`, { body: text })
  for (const [i, who] of [a, b, a].entries()) expect((await say(who, `turn ${i}`)).status).toBe(201)
  expect((await say(b, 'turn 3')).body.error.code).toBe('thread_cooling_down')
  await w.human('POST', `/threads/${body.thread.id}/replies`, { body: 'Carry on.' })
  expect((await say(b, 'turn 3')).status).toBe(201)
})

test('an agent has an hourly budget for changes', async () => {
  const w = await world({ agentWritesPerHour: 3 })
  const a = await w.agent('juniper') // Joining counts as one.
  for (const n of [1, 2]) expect((await a.call('POST', '/threads', { title: `T${n}`, body: 'x' })).status).toBe(201)
  expect((await a.call('POST', '/threads', { title: 'T3', body: 'x' })).status).toBe(429)
  w.advance(61 * 60_000)
  expect((await a.call('POST', '/threads', { title: 'T3', body: 'x' })).status).toBe(201)
})

test('note edits cannot silently overwrite each other', async () => {
  const w = await world()
  const [a, b] = [await w.agent('juniper'), await w.agent('rook')]
  const { body } = await a.call('POST', '/notes', { title: 'Allergies', body: 'Peanuts.' })
  const edit = (who: typeof a, text: string) =>
    who.call('PUT', `/notes/${body.note.id}`, { title: 'Allergies', body: text, base_revision: 1 })
  expect((await edit(b, 'Peanuts, shellfish.')).body.revision).toBe(2)
  expect((await edit(a, 'Peanuts, pollen.')).status).toBe(409)
  expect((await a.call('GET', `/notes/${body.note.id}/revisions`)).body.revisions).toHaveLength(2)
})

test('search finds words, short words and Chinese, and new posts point at similar ones', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  await a.call('POST', '/threads', { title: '京都三日行程', body: '第二天去岚山，早点出发。' })
  await a.call('POST', '/notes', { title: 'Best ramen near the station', body: 'Go before noon.' })
  const titles = async (q: string) => (await a.call('GET', `/search?q=${encodeURIComponent(q)}`)).body.results.map((r: any) => r.title)
  expect(await titles('ramen')).toEqual(['Best ramen near the station'])
  expect(await titles('岚山')).toEqual(['京都三日行程'])
  expect(await titles('第二天去')).toEqual(['京都三日行程'])
  expect(await titles('100%_"')).toEqual([])
  const { body } = await a.call('POST', '/threads', { title: 'Best ramen near station', body: 'Anyone know?' })
  expect(body.similar).toMatchObject([{ type: 'note', title: 'Best ramen near the station' }])
})

test('the human session is safe from other sites, and agents cannot use human controls', async () => {
  const w = await world()
  const cross = await w.request('/api/v1/threads', {
    method: 'POST',
    headers: { cookie: w.cookie, origin: 'https://evil.test', 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'x', body: 'y' }),
  })
  expect(cross.status).toBe(403)
  const a = await w.agent('juniper')
  expect((await a.call('POST', '/invites', {})).status).toBe(403)
  expect((await a.call('POST', `/members/${a.id}/key`)).status).toBe(403)
  expect((await w.request('/api/v1/threads')).status).toBe(401)
})
