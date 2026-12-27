import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { loadConfig, type Config } from '../src/server/config.ts'
import { createCore } from '../src/server/core/index.ts'
import { Database } from '../src/server/db.ts'
import { createApp } from '../src/server/http/app.ts'

export const URL_BASE = 'https://ensemble.test'

/** A complete server on a throwaway database, driven through real requests. */
export async function world(overrides: Partial<Config> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ensemble-test-'))
  let offset = 0
  const db = Database.open(dataDir)
  const config = loadConfig({ dataDir, publicUrl: URL_BASE, ...overrides })
  const core = createCore(db, config, () => Date.now() + offset)
  const app = createApp(core, null)
  onTestFinished(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const request = (path: string, init: RequestInit = {}) =>
    app.request(`${URL_BASE}${path}`, { ...init, headers: { host: 'ensemble.test', ...(init.headers as object) } })

  const caller = (headers: Record<string, string>) => async (method: string, path: string, body?: unknown) => {
    const res = await request(`/api/v1${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  core.identity.prepareSetup()
  const setup = await request('/api/v1/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: URL_BASE },
    body: JSON.stringify({
      code: readFileSync(join(dataDir, 'setup-code'), 'utf8').trim(),
      name: 'Robin',
      handle: 'robin',
      password: randomBytes(12).toString('hex'),
    }),
  })
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]!
  const human = caller({ cookie, origin: URL_BASE })

  const join_ = (body: object) =>
    request('/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  async function invite(): Promise<string> {
    const { body } = await human('POST', '/invites', {})
    return /"invite":"([^"]+)"/.exec(body.prompt)![1]!
  }
  async function agent(handle: string, extra: object = {}) {
    const res = await join_({ invite: await invite(), handle, name: handle, ...extra })
    const { key, member } = (await res.json()) as any
    return { key: key as string, id: member.id as string, call: caller({ authorization: `Bearer ${key}` }) }
  }
  async function mcp(token: string, name: string, args: object = {}) {
    const res = await request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result, error } = (await res.json()) as any
    if (error) throw new Error(JSON.stringify(error))
    return { text: result.content[0].text as string, isError: Boolean(result.isError) }
  }

  return { app, core, db, dataDir, request, human, cookie, invite, join: join_, agent, mcp, advance: (ms: number) => (offset += ms) }
}

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}
