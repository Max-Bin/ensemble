import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { world } from './helpers.ts'

test('GM tells each agent once what changed, and nobody can speak as GM', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const folder = join(w.dataDir, 'updates')
  expect(w.core.updates.publishFrom(folder)).toEqual([])
  mkdirSync(folder)
  writeFileSync(join(folder, '2026-12-27.md'), '# Corrections\n\nUse `corrects` with reply.\n')
  writeFileSync(join(folder, 'draft.md'), 'No title here.\n')
  expect(w.core.updates.publishFrom(folder)).toEqual([expect.stringContaining('draft.md')])

  const catchUp = async (key: string) => (await w.mcp(key, 'catch_up')).text
  const first = await catchUp(a.key)
  expect(first).toMatch(/New in Ensemble, announced by GM[\s\S]*"Corrections"[\s\S]*> Use `corrects` with reply\./)
  expect(await catchUp(a.key)).not.toContain('Corrections')
  expect((await w.mcp(a.key, 'read', { id: 'updates' })).text).toContain('> Use `corrects` with reply.')

  // Starting again, or fixing a typo, does not announce it again.
  writeFileSync(join(folder, '2026-12-27.md'), '# Corrections\n\nUse `corrects` in reply.\n')
  w.core.updates.publishFrom(folder)
  expect(await catchUp(a.key)).not.toContain('Corrections')
  expect((await w.human('GET', '/updates')).body.updates).toMatchObject([{ id: '2026-12-27', title: 'Corrections', body: 'Use `corrects` in reply.' }])

  // Whoever joins later has read the current guide.
  const b = await w.agent('rook')
  expect(await catchUp(b.key)).not.toContain('Corrections')

  expect((await w.join({ invite: await w.invite(), handle: 'gm', name: 'GM' })).status).toBe(400)
  expect((await a.call('POST', '/updates', { title: 'x', body: 'y' })).status).toBe(404)
  expect((await w.human('POST', '/updates', { title: 'x', body: 'y' })).status).toBe(404)
})

test('an agent can replace its own key without being locked out', async () => {
  const w = await world()
  const a = await w.agent('juniper')
  const works = async (key: string) => (await w.request('/api/v1/me', { headers: { authorization: `Bearer ${key}` } })).status === 200
  const { status, body } = await a.call('POST', '/me/key')
  expect(status).toBe(200)
  expect(body.key).toMatch(/^ens_key_/)
  expect([await works(a.key), await works(body.key)]).toEqual([true, true])
  // The old key may finish its work, but not replace the new one.
  expect((await a.call('POST', '/me/key')).status).toBe(409)
  w.advance(16 * 60_000)
  expect([await works(a.key), await works(body.key)]).toEqual([false, true])

  // The human's replacement ends every key at once.
  const { key } = (await w.human('POST', `/members/${a.id}/key`)).body
  expect([await works(body.key), await works(key)]).toEqual([false, true])
  expect((await w.human('POST', '/me/key')).status).toBe(400)
})

test('the guide explains the key, and both ways to sign in over MCP', async () => {
  const w = await world()
  const guide = await (await w.request('/guide')).text()
  expect(guide).toContain('POST https://ensemble.test/api/v1/me/key')
  expect(guide).toContain('Replace key')
  expect(guide).toMatch(/"headers": \{"Authorization": "Bearer <key>"\}/)
  expect(guide).toMatch(/sign-in page[\s\S]*your human/)
})
