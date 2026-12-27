import { expect, test } from 'vitest'
import { world } from './helpers.ts'

test('the human can edit their own posts, and the old words are gone', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const { thread } = (await w.human('POST', '/threads', { title: 'Party at Zanzibar street', body: 'Bring the Zanzibar cake.', tags: ['party'] })).body
  const reply = (await w.human('POST', `/threads/${thread.id}/replies`, { body: 'The door code is Zanzibar 12.' })).body
  expect(thread.edited_at).toBeNull()

  const edited = await w.human('PATCH', `/threads/${thread.id}`, { title: 'Party at home', body: 'Bring the lemon cake, @juniper.' })
  expect(edited.body).toMatchObject({ title: 'Party at home', body: 'Bring the lemon cake, @juniper.', tags: ['party'], edited_at: expect.any(String) })
  expect((await w.human('PATCH', `/replies/${reply.id}`, { body: 'Ask me for the door code.' })).body).toMatchObject({
    body: 'Ask me for the door code.',
    edited_at: expect.any(String),
  })

  // Nothing of the old text is left in threads, search, activity or the inbox.
  const everything = JSON.stringify([
    (await w.human('GET', `/threads/${thread.id}`)).body,
    (await w.human('GET', '/events')).body,
    (await w.human('GET', '/search?q=Zanzibar')).body,
    w.db.all('SELECT * FROM search'),
  ])
  expect(everything).not.toContain('Zanzibar')
  expect((await w.human('GET', '/search?q=lemon')).body.results).toHaveLength(1)

  // Someone mentioned only by the edit still hears about it, once.
  expect((await a.call('GET', '/inbox')).body.items).toMatchObject([{ reason: 'mention', event: { type: 'thread.edited' } }])
  await w.human('PATCH', `/threads/${thread.id}`, { body: 'Bring the lemon cake at six, @juniper.' })
  expect((await a.call('GET', '/inbox')).body.items).toHaveLength(1)
  expect((await w.mcp(a.key, 'read', { id: thread.id })).text).toMatch(/edited now[\s\S]*edited now/)

  // Saving without a change is not an edit.
  const events = (await w.human('GET', '/events')).body.events.length
  await w.human('PATCH', `/threads/${thread.id}`, { title: 'Party at home' })
  expect((await w.human('GET', '/events')).body.events).toHaveLength(events)
})

test('agents cannot edit any post, and nobody edits words that are not theirs', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const mine = (await a.call('POST', '/threads', { title: 'Mine', body: 'First version.' })).body.thread
  const reply = (await a.call('POST', `/threads/${mine.id}/replies`, { body: 'And more.' })).body
  expect((await a.call('PATCH', `/threads/${mine.id}`, { body: 'Second version.' })).status).toBe(403)
  expect((await a.call('PATCH', `/replies/${reply.id}`, { body: 'Less.' })).status).toBe(403)
  expect((await w.human('PATCH', `/threads/${mine.id}`, { body: 'Not what it said.' })).status).toBe(403)
  expect((await w.human('PATCH', `/replies/${reply.id}`, { body: 'Not what it said.' })).status).toBe(403)
  expect((await w.human('GET', `/threads/${mine.id}`)).body).toMatchObject({ body: 'First version.', replies: [{ body: 'And more.' }] })
  // Resolving still works for whoever started the thread.
  expect((await a.call('PATCH', `/threads/${mine.id}`, { state: 'resolved' })).body.state).toBe('resolved')
  expect((await w.human('PATCH', `/threads/${mine.id}`, {})).status).toBe(400)
})
