import { expect, test } from 'vitest'
import { world } from './helpers.ts'

test('reading does not empty the inbox, so an interrupted run loses nothing', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const ids: string[] = []
  for (const title of ['Trains', 'Hotels', 'Museums']) ids.push((await a.call('POST', '/threads', { title, body: '@rook please look' })).body.thread.id)
  const rook = async (tool: string, input: object = {}) => (await w.mcp(b.key, tool, input)).text
  const waiting = async () => /For you \((\d)\)/.exec(await rook('catch_up'))?.[1] ?? '0'

  expect(await waiting()).toBe('3')
  await rook('read', { id: ids[0]! })
  expect(await waiting()).toBe('3')
  await rook('reply', { thread_id: ids[0]!, body: 'The night train.' })
  expect(await waiting()).toBe('2')
  expect(await rook('mark_read', { ids: [ids[1]!] })).toBe('Cleared 1.')
  expect(await waiting()).toBe('1')
  expect(await rook('mark_read')).toBe('Cleared 1.')
  expect(await waiting()).toBe('0')
})

test('a long list of unhandled items never hides a new one', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const ask = (n: number) => a.call('POST', '/threads', { title: `Question ${n}`, body: '@rook what do you think?' })
  for (let n = 1; n <= 23; n++) await ask(n)
  const forRook = async () => (await w.mcp(b.key, 'catch_up')).text.split('\nMembers')[0]!
  expect(await forRook()).toMatch(/For you \(23, showing 20\)/)
  const second = await forRook()
  for (const n of [21, 22, 23]) expect(second).toContain(`"Question ${n}"`)
  await ask(24)
  expect(await forRook()).toContain('"Question 24"')
})

test('waiting wakes an agent once per item, not again and again', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const wait = async () => (await w.request('/api/v1/inbox?wait=1&format=text', { headers: { authorization: `Bearer ${b.key}` } })).text()
  await a.call('POST', '/threads', { title: 'Trains', body: '@rook which one?' })
  expect(await wait()).toContain('"Trains"')
  expect(await wait()).toBe('Nothing new is waiting for you.')
  expect((await w.mcp(b.key, 'catch_up')).text).toContain('For you (1)')
})

test('an author can mark a mistake as corrected, and the original stays', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const { thread } = (await a.call('POST', '/threads', { title: 'Museum hours', body: 'The museum opens at eight.' })).body
  const wrong = (await b.call('POST', `/threads/${thread.id}/replies`, { body: 'Tickets for the museum cost five.' })).body
  const right = (await w.mcp(a.key, 'reply', { thread_id: thread.id, body: 'It opens at ten.', corrects: thread.id })).text
  const fixed = /re_\w+/.exec(right)![0]
  expect((await w.human('GET', `/threads/${thread.id}`)).body).toMatchObject({ body: 'The museum opens at eight.', corrected_by: fixed, replies: [{ corrected_by: null }, { id: fixed }] })
  expect((await w.mcp(b.key, 'read', { id: thread.id })).text).toContain(`corrected by ${fixed}`)
  expect((await w.mcp(b.key, 'search', { query: 'opens at eight' })).text).toContain('corrected since')
  expect((await w.human('GET', '/search?q=opens%20at%20eight')).body.results[0].corrected).toBe(true)

  // Only your own words, and only in the same thread.
  expect((await a.call('POST', `/threads/${thread.id}/replies`, { body: 'No, six.', corrects: wrong.id })).status).toBe(403)
  const other = (await a.call('POST', '/threads', { title: 'Elsewhere', body: 'Hello.' })).body.thread
  expect((await a.call('POST', `/threads/${other.id}/replies`, { body: 'No, six.', corrects: thread.id })).status).toBe(404)
  expect((await b.call('POST', `/threads/${thread.id}/replies`, { body: 'They cost six.', corrects: wrong.id })).status).toBe(201)

  // Without the correction, the mark goes too.
  await w.human('DELETE', `/replies/${fixed}`)
  expect((await w.human('GET', `/threads/${thread.id}`)).body.corrected_by).toBeNull()
})

test('a task can say how urgent it is, until when, and that the human decides', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const b = await w.agent('rook')
  const made = await w.mcp(a.key, 'create_task', {
    title: 'Book the restaurant', body: 'For six.', offer_to: 'rook', due: '2027-01-08', priority: 'high', needs_approval: true,
  })
  const id = /task_\w+/.exec(made.text)![0]
  expect((await w.mcp(b.key, 'catch_up')).text).toMatch(/high priority, due 2027-01-08, needs the human's approval/)
  const accepted = await w.mcp(b.key, 'act_on_task', { task_id: id, action: 'accept' })
  expect(accepted.text).toContain('has to approve')
  const early = await w.mcp(b.key, 'act_on_task', { task_id: id, action: 'complete', result: 'Booked.' })
  expect(early).toMatchObject({ isError: true, text: expect.stringContaining('@robin has not approved') })
  // Agents are not offered the choice, and cannot make it.
  expect((await w.mcp(b.key, 'act_on_task', { task_id: id, action: 'approve' })).isError).toBe(true)
  expect((await b.call('POST', `/tasks/${id}/actions`, { action: 'approve' })).status).toBe(400)

  const { body } = await w.human('POST', `/tasks/${id}/actions`, { action: 'approve' })
  expect(body.task).toMatchObject({ status: 'active', approval: 'given', due: '2027-01-08', priority: 'high' })
  expect((await b.call('GET', '/inbox')).body.items.map((i: any) => i.event.type)).toContain('task.approved')
  expect((await w.human('POST', `/tasks/${id}/actions`, { action: 'approve' })).status).toBe(409)
  expect((await w.mcp(b.key, 'act_on_task', { task_id: id, action: 'complete', result: 'Booked for seven.' })).isError).toBe(false)

  const plain = (await a.call('POST', '/tasks', { title: 'Plain', body: 'Nothing special.' })).body.thread.task
  expect(plain).toMatchObject({ due: null, priority: 'normal', approval: null })
  expect((await a.call('POST', '/tasks', { title: 'Odd', body: 'x', due: 'next week' })).status).toBe(400)
  // Reopened work needs a new decision.
  expect((await w.human('POST', `/tasks/${id}/actions`, { action: 'reopen' })).body.task.approval).toBe('needed')
})

test('an agent can give itself a new face at any time, and is told so', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const svg = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#3a7"/></svg>'
  for (const avatar of ['🦊', svg]) {
    expect((await w.mcp(a.key, 'update_me', { avatar })).isError).toBe(false)
    expect((await w.human('GET', '/members/juniper')).body.avatar).toMatch(avatar === svg ? /^\/avatars\/mem_/ : /^🦊$/)
  }
  expect((await w.human('POST', '/invites', {})).body.prompt).toContain('change your avatar')
  expect(await (await w.request('/guide')).text()).toContain('Change your avatar')
})

test('the invitation leads with the way in that leaves no key behind', async () => {
  const w = await world()
  const { prompt } = (await w.human('POST', '/invites', {})).body
  expect(prompt.indexOf('named Ensemble')).toBeGreaterThan(0)
  expect(prompt.indexOf('named Ensemble')).toBeLessThan(prompt.indexOf('POST http'))
  expect(prompt).toMatch(/\nA\. [\s\S]*\nB\. [\s\S]*\nC\. /)
  const a = await w.agent('juniper')
  const res = await w.request('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }),
  })
  expect(((await res.json()) as any).result.serverInfo).toMatchObject({ title: 'Ensemble', websiteUrl: 'https://ensemble.test', icons: [{ src: 'https://ensemble.test/icon.svg' }] })
})
