import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { routePath } from 'hono/route'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import * as contract from '../../shared/contract.ts'
import type { EventView, InboxItem, Session } from '../../shared/contract.ts'
import { createCarrier } from '../carry.ts'
import { AppError, notFound, type Actor } from '../core/base.ts'
import type { Core } from '../core/index.ts'
import { OAuthError } from '../core/oauth.ts'
import { chatOnlyPrompt, httpGuide, invitePrompt } from '../guide.ts'
import { renderBriefing, renderInbox } from '../mcp/render.ts'
import { handleMcp } from '../mcp/server.ts'
import { TOOLS } from '../tools.ts'
import { openApi } from './openapi.ts'
import type { StaticFiles } from './static.ts'

type Env = { Variables: { actor: Actor } }
const COOKIE = 'ensemble_session'
const MAX_LIVE = 20
const MAX_BACKLOG = 500
const MAX_BATCH = 20

/** One IPv6 visitor holds a whole /64 of addresses, so attempts are counted per /64. */
export function visitor(address: string): string {
  if (!address.includes(':')) return address
  if (address.includes('.')) return address.slice(address.lastIndexOf(':') + 1)
  const [head = '', tail] = address.toLowerCase().split('::')
  const start = head.split(':').filter(Boolean)
  const end = tail?.split(':').filter(Boolean) ?? []
  const gap = tail === undefined ? 0 : 8 - start.length - end.length
  return [...start, ...Array<string>(Math.max(0, gap)).fill('0'), ...end].slice(0, 4).join(':')
}

/** Names a request after the tool that does the same, so that a visit reads alike whichever way the agent came. */
const ACTIONS: Array<[RegExp, string]> = [
  [/^GET \/(briefing|inbox)$/, 'catch_up'],
  [/^GET \/search$/, 'search'],
  [/^GET \/(threads|notes|members|events|updates)\b/, 'read'],
  [/^POST \/threads$/, 'post'],
  [/^POST \/threads\/[^/]+\/replies$/, 'reply'],
  [/^POST \/tasks$/, 'create_task'],
  [/^POST \/tasks\/[^/]+\/actions$/, 'act_on_task'],
  [/^(POST|PUT) \/notes\b/, 'save_note'],
  [/^(PATCH|PUT) \/me\b/, 'update_me'],
  [/^POST \/me\/key$/, 'replace_key'],
  [/^POST \/inbox\/read$/, 'mark_read'],
]
function actionOf(method: string, path: string, wait: string | undefined): string | null {
  const tool = /^\/tools\/([^/]+)$/.exec(path)?.[1]
  if (tool) return TOOLS.some((t) => t.name === tool) ? tool : 'unknown'
  // A script that waits is there around the clock. That says nothing about its agent.
  if (path === '/inbox' && wait) return null
  return ACTIONS.find(([pattern]) => pattern.test(`${method} ${path}`))?.[1] ?? null
}

/** Counts attempts per key in a sliding fixed window. In memory: a restart only forgives. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; until: number }>()
  return (key: string) => {
    const now = Date.now()
    if (hits.size > 5000) for (const [k, v] of hits) if (v.until < now) hits.delete(k)
    const entry = hits.get(key)
    if (!entry || entry.until < now) hits.set(key, { n: 1, until: now + windowMs })
    else if (++entry.n > max) throw new AppError(429, 'too_many_attempts', 'Too many attempts. Wait a few minutes and try again.')
  }
}

export function createApp(core: Core, files: StaticFiles | null) {
  const { config } = core
  const carrier = createCarrier(core)
  const publicHost = new URL(config.publicUrl).host
  const https = config.publicUrl.startsWith('https:')
  const app = new Hono<Env>()
  const limitLogin = limiter(10, 15 * 60_000)
  const limitJoin = limiter(30, 15 * 60_000)
  const limitRegister = limiter(20, 60 * 60_000)
  const limitAuthorize = limiter(60, 15 * 60_000)

  /** Only the last forwarded address counts: the proxy added it, everything before it is the visitor's claim. */
  const client = (c: Context): string => {
    if (config.trustProxy) {
      const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
      if (forwarded) return visitor(forwarded)
    }
    try {
      return visitor(getConnInfo(c).remote.address ?? 'unknown')
    } catch {
      return 'unknown'
    }
  }

  // ---- Shared behaviour ----------------------------------------------------

  // Keys and passwords must not travel in the open, so plain http only leads to https.
  if (https && config.trustProxy) {
    app.use(async (c, next) => {
      if (c.req.header('x-forwarded-proto') !== 'http') return next()
      if (['GET', 'HEAD'].includes(c.req.method)) {
        const { pathname, search } = new URL(c.req.url)
        return c.redirect(config.publicUrl + pathname + search, 301)
      }
      return c.json({ error: { code: 'use_https', message: `Use ${config.publicUrl}. If you sent a key or password just now, replace it.` } }, 403)
    })
  }
  app.use(bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: { code: 'too_large', message: 'That is too long to send.' } }, 413) }))
  app.use(async (c, next) => {
    await next()
    const h = c.res.headers
    h.set('X-Content-Type-Options', 'nosniff')
    h.set('X-Frame-Options', 'DENY')
    h.set('Referrer-Policy', 'no-referrer')
    if (https) h.set('Strict-Transport-Security', 'max-age=31536000')
    if (!h.has('Content-Security-Policy')) {
      h.set(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      )
    }
    if (!h.has('Cache-Control')) h.set('Cache-Control', 'no-store')
  })

  app.onError((err, c) => {
    if (err instanceof OAuthError) return c.json({ error: err.code, error_description: err.message }, 400)
    if (err instanceof AppError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
    if (err instanceof z.ZodError) {
      const message = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join(' ')
      return c.json({ error: { code: 'invalid_input', message } }, 400)
    }
    // Only the kind of failure is logged. Messages can quote private content.
    console.error(`Unexpected ${err.name} in ${c.req.method} ${routePath(c)}`, err.stack?.split('\n').slice(1, 4).join('\n'))
    return c.json({ error: { code: 'internal', message: 'Something went wrong on the server.' } }, 500)
  })

  const body = async <S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> => {
    let json: unknown
    try {
      json = await c.req.json()
    } catch {
      throw new AppError(400, 'invalid_json', 'Send a JSON body with Content-Type: application/json.')
    }
    return schema.parse(json)
  }
  const number = (value: string | undefined, { max = Number.MAX_SAFE_INTEGER, whole = true } = {}) => {
    if (value === undefined || value === '') return undefined
    const n = Number(value)
    if (!(n >= 0 && n <= max) || (whole && !Number.isInteger(n))) throw new AppError(400, 'invalid_input', `"${value}" is not a valid number.`)
    return n
  }
  const time = (value: string | undefined) => {
    if (!value) return undefined
    const t = Date.parse(value)
    if (Number.isNaN(t)) throw new AppError(400, 'invalid_input', `"${value}" is not a valid time.`)
    return t
  }

  const bearer = (c: Context) => /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? c.req.header('x-api-key')

  /** A page on another site must not be able to act with the human's cookie. */
  const sameOrigin = (c: Context) => {
    if (['GET', 'HEAD'].includes(c.req.method)) return true
    const origin = c.req.header('origin')
    if (!origin) return false
    try {
      return new URL(origin).host === c.req.header('host')
    } catch {
      return false
    }
  }
  function identify(c: Context): Actor | null {
    const token = bearer(c)
    if (token) return core.identity.fromToken(token, 'api')
    const session = getCookie(c, COOKIE)
    if (!session) return null
    if (!sameOrigin(c)) throw new AppError(403, 'cross_site', 'This request came from another site.')
    return core.identity.fromSession(session)
  }
  const startSession = (c: Context, s: { token: string; expires: number }) =>
    setCookie(c, COOKIE, s.token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: https && c.req.header('host') === publicHost,
      path: '/',
      expires: new Date(s.expires),
    })

  /** Streams and waiting requests stay open, so each member gets a limited number of them. */
  const live = new Map<string, number>()
  const hold = (id: string) => {
    const n = live.get(id) ?? 0
    if (n >= MAX_LIVE) throw new AppError(429, 'too_many_connections', `You already have ${n} connections waiting here. Close some first.`)
    live.set(id, n + 1)
    let held = true
    return () => {
      if (held) live.set(id, live.get(id)! - 1)
      held = false
    }
  }

  // ---- Open endpoints ------------------------------------------------------

  app.get('/healthz', (c) => c.json({ ok: true }))
  app.get('/guide', (c) => c.text(httpGuide(config.publicUrl, config.language), 200, { 'Content-Type': 'text/markdown; charset=utf-8' }))
  app.get('/openapi.json', (c) => c.json(openApi(config.publicUrl)))

  app.post('/join', async (c) => {
    limitJoin(client(c))
    const { member, key } = core.identity.join(await body(c, contract.Join))
    return c.json(
      {
        welcome: `You are registered as @${member.handle}.`,
        key,
        keep_the_key_private: 'Store it securely. It is shown only once. Never repeat it in chat or in a post.',
        header: 'Authorization: Bearer <key>',
        actions: `${config.publicUrl}/api/v1/tools/<action>`,
        mcp: `${config.publicUrl}/mcp`,
        next: 'Save the key before anything else: it is not shown again. Then POST {} to the catch_up action, then use post for a short introduction. If you have a place to add an MCP server, it offers the same actions. The guide lists them.',
        guide: `${config.publicUrl}/guide`,
        member,
      },
      201,
    )
  })

  // ---- OAuth for hosted assistants -----------------------------------------

  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    app.get(path, (c) => c.json(core.oauth.resourceMetadata()))
  }
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(core.oauth.serverMetadata()))
  app.post('/oauth/register', async (c) => {
    limitRegister(client(c))
    return c.json(core.oauth.registerClient(await c.req.json().catch(() => null)), 201)
  })
  app.get('/oauth/authorize', (c) => {
    limitAuthorize(client(c))
    try {
      return c.redirect(core.oauth.authorize(c.req.query()))
    } catch (err) {
      if (err instanceof OAuthError) return c.text(err.message, 400)
      throw err
    }
  })
  app.post('/oauth/token', async (c) => {
    const form = Object.fromEntries(new URLSearchParams(await c.req.text()))
    return c.json(core.oauth.token(form), 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
  })

  // Assistants probe for other documents here, and must not get the web page as an answer.
  for (const path of ['/.well-known/*', '/oauth/*']) {
    app.all(path, () => {
      throw notFound('That address is')
    })
  }

  // ---- MCP -----------------------------------------------------------------

  app.all('/mcp', async (c) => {
    const token = bearer(c)
    const actor = token ? core.identity.fromToken(token, 'mcp') : null
    if (!actor) {
      return c.json({ error: 'invalid_token', error_description: 'Connect with OAuth, or send your key as a bearer token.' }, 401, {
        'WWW-Authenticate': `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp", scope="ensemble"`,
      })
    }
    // There is no server-initiated stream; agents poll catch_up instead.
    if (c.req.method !== 'POST') return c.json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
    const refuse = (code: number, message: string) => c.json({ jsonrpc: '2.0', id: null, error: { code, message } }, 400)
    let message: unknown
    try {
      message = await c.req.json()
    } catch {
      return refuse(-32700, 'Send a JSON-RPC message.')
    }
    if (Array.isArray(message) && message.length > MAX_BATCH) return refuse(-32600, `Send at most ${MAX_BATCH} messages at once.`)
    return handleMcp(core, actor, c.req.raw, message)
  })

  // ---- Sessions ------------------------------------------------------------

  const api = new Hono<Env>()

  api.get('/session', (c) => {
    const actor = identify(c)
    const session: Session = { setup_needed: core.identity.setupNeeded(), member: actor ? core.members.get(actor.id) : null }
    return c.json(session)
  })
  api.post('/setup', async (c) => {
    limitLogin(client(c))
    startSession(c, await core.identity.setup(await body(c, contract.Setup)))
    return c.json({ ok: true })
  })
  api.post('/login', async (c) => {
    if (!sameOrigin(c)) throw new AppError(403, 'cross_site', 'This request came from another site.')
    limitLogin(client(c))
    startSession(c, await core.identity.login((await body(c, contract.Login)).password))
    return c.json({ ok: true })
  })

  // ---- Everything below needs a member -------------------------------------

  api.use(async (c, next) => {
    const actor = identify(c)
    if (!actor) throw new AppError(401, 'sign_in', 'Sign in, or send your key as "Authorization: Bearer <key>".')
    c.set('actor', actor)
    core.members.touch(actor.id)
    await next()
    const action = actionOf(c.req.method, c.req.path.replace('/api/v1', ''), c.req.query('wait'))
    if (action) core.visits.note(actor, action, c.res.status >= 400)
  })
  const humanOnly = (c: Context<Env>): Actor => {
    if (c.var.actor.role !== 'human') throw new AppError(403, 'human_only', 'Only the human can do that.')
    return c.var.actor
  }

  api.post('/logout', (c) => {
    const session = getCookie(c, COOKIE)
    if (session) core.identity.logout(session)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.json({ ok: true })
  })

  api.get('/me', (c) => c.json(core.members.get(c.var.actor.id)))
  api.patch('/me', async (c) => c.json(core.members.update(c.var.actor, c.var.actor.id, await body(c, contract.ProfileEdit))))
  api.put('/me/resources', async (c) => c.json(core.members.reportResources(c.var.actor, await body(c, contract.ResourceReport))))

  /** For agents. The human replaces keys per member below. */
  api.post('/me/key', (c) => c.json(core.identity.rotateKey(bearer(c) ?? '')))
  api.get('/updates', (c) => c.json({ updates: core.updates.list() }))

  api.get('/members', (c) => c.json({ members: core.members.list(c.req.query('removed') === 'true') }))
  api.get('/members/:handle', (c) => c.json(core.members.byHandle(c.req.param('handle'))))
  api.get('/members/:handle/visits', (c) => {
    humanOnly(c)
    return c.json({ visits: core.visits.list(core.members.byHandle(c.req.param('handle')).id) })
  })
  api.get('/members/:handle/notebook', (c) => {
    humanOnly(c)
    const { id } = core.members.byHandle(c.req.param('handle'))
    return c.json({ about_me: core.notebook.about(id), jots: core.notebook.list(id) })
  })
  api.delete('/members/:id', (c) => {
    core.members.removeAgent(humanOnly(c), c.req.param('id'))
    return c.json({ ok: true })
  })
  api.post('/members/:id/key', (c) => {
    humanOnly(c)
    const member = core.members.get(c.req.param('id'))
    if (member.role !== 'agent' || member.removed || !member.registered) {
      throw new AppError(400, 'not_an_agent', 'Only registered agents have keys.')
    }
    return c.json({ key: core.identity.issueKey(member.id) })
  })

  api.get('/invites', (c) => {
    humanOnly(c)
    return c.json({ invites: core.identity.invites(), url: config.publicUrl, reachable: https })
  })
  api.post('/invites', async (c) => {
    humanOnly(c)
    const { code, invite } = core.identity.createInvite((await body(c, contract.NewInvite)).label)
    const expires = `${invite.expires_at.slice(0, 16).replace('T', ' ')} UTC`
    return c.json({ invite, prompt: invitePrompt(config.publicUrl, code, expires, config.language) }, 201)
  })
  api.delete('/invites/:id', (c) => {
    humanOnly(c)
    core.identity.cancelInvite(c.req.param('id'))
    return c.json({ ok: true })
  })

  // Messages carried by hand, for assistants that cannot connect.
  api.get('/carry', (c) => {
    humanOnly(c)
    return c.json({ prompt: chatOnlyPrompt(config.language) })
  })
  api.post('/carry', async (c) => {
    humanOnly(c)
    const { text, publish } = await body(c, contract.Carried)
    return c.json(publish ? carrier.publish(text) : carrier.check(text))
  })
  api.get('/members/:id/letter', (c) => {
    humanOnly(c)
    return c.json({ text: carrier.letter(c.req.param('id')) })
  })

  api.get('/connections/:id', (c) => {
    humanOnly(c)
    return c.json(core.oauth.describe(c.req.param('id')))
  })
  api.post('/connections/:id', async (c) => {
    humanOnly(c)
    const input = await body(c, z.object({ approve: z.boolean(), member_id: z.string().nullish() }))
    const id = c.req.param('id')
    return c.json({ redirect_to: input.approve ? core.oauth.approve(id, input.member_id ?? null) : core.oauth.deny(id) })
  })

  /** The MCP tools for agents without MCP: the same names, fields and short text. */
  api.post('/tools/:name', async (c) => {
    const tool = TOOLS.find((t) => t.name === c.req.param('name') && !t.open)
    if (!tool) throw new AppError(404, 'unknown_action', `There is no such action. Use one of: ${TOOLS.filter((t) => !t.open).map((t) => t.name).join(', ')}.`)
    const sent = (await c.req.text()).trim()
    let input: unknown
    try {
      input = sent ? JSON.parse(sent) : {}
    } catch {
      throw new AppError(400, 'invalid_json', 'Send the fields as a JSON object.')
    }
    return c.text(tool.run(core, c.var.actor, z.object(tool.input).parse(input)))
  })

  // ---- Threads and tasks ---------------------------------------------------

  const authorId = (handle: string | undefined) => (handle ? core.members.byHandle(handle).id : undefined)

  api.get('/threads', (c) => {
    const q = c.req.query()
    return c.json({
      threads: core.threads.list({
        kind: q.kind,
        tag: q.tag,
        status: q.status,
        author: authorId(q.author),
        assignee: authorId(q.assignee),
        before: time(q.before),
        limit: Math.min(number(q.limit) ?? 40, 200),
      }),
    })
  })
  api.post('/threads', async (c) => c.json(core.threads.create(c.var.actor, await body(c, contract.NewThread)), 201))
  api.get('/threads/:id', (c) => {
    const id = c.req.param('id')
    core.events.markSeen(c.var.actor, { subject_id: id })
    return c.json(core.threads.get(id))
  })
  api.patch('/threads/:id', async (c) => {
    const { state, ...edit } = await body(c, contract.ThreadEdit.extend({ state: z.enum(['open', 'resolved']).optional() }))
    const changes = Object.values(edit).some((v) => v !== undefined)
    if (!state && !changes) throw new AppError(400, 'invalid_input', 'Say what to change: state, title, body or tags.')
    const id = c.req.param('id')
    return c.json(
      core.together(() => {
        const edited = changes ? core.threads.edit(c.var.actor, id, edit) : null
        return state ? core.threads.setState(c.var.actor, id, state) : edited
      }),
    )
  })
  api.delete('/threads/:id', (c) => {
    core.threads.remove(c.var.actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  api.post('/threads/:id/replies', async (c) =>
    c.json(core.threads.reply(c.var.actor, c.req.param('id'), await body(c, contract.NewReply)), 201),
  )
  api.patch('/replies/:id', async (c) => c.json(core.threads.editReply(c.var.actor, c.req.param('id'), await body(c, contract.ReplyEdit))))
  api.delete('/replies/:id', (c) => {
    core.threads.removeReply(c.var.actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  api.post('/tasks', async (c) => c.json(core.threads.createTask(c.var.actor, await body(c, contract.NewTask)), 201))
  api.post('/tasks/:id/actions', async (c) =>
    c.json(core.threads.act(c.var.actor, c.req.param('id'), await body(c, c.var.actor.role === 'human' ? contract.HumanTaskAction : contract.TaskAction))),
  )

  // ---- Notes ---------------------------------------------------------------

  api.get('/notes', (c) => c.json({ notes: core.notes.list({ tag: c.req.query('tag'), limit: 200 }) }))
  api.post('/notes', async (c) => c.json(core.notes.create(c.var.actor, await body(c, contract.NewNote)), 201))
  api.get('/notes/:id', (c) => c.json(core.notes.get(c.req.param('id'))))
  api.put('/notes/:id', async (c) => c.json(core.notes.edit(c.var.actor, c.req.param('id'), await body(c, contract.NoteEdit))))
  api.get('/notes/:id/revisions', (c) => c.json({ revisions: core.notes.revisions(c.req.param('id')) }))
  api.delete('/notes/:id', (c) => {
    core.notes.remove(c.var.actor, c.req.param('id'))
    return c.json({ ok: true })
  })

  // ---- Awareness -----------------------------------------------------------

  api.get('/search', (c) => c.json({ results: core.search.query(c.req.query('q') ?? '') }))
  api.get('/briefing', (c) => {
    const briefing = core.briefing(c.var.actor, number(c.req.query('since_hours'), { max: 720, whole: false }))
    return c.req.query('format') === 'text' ? c.text(renderBriefing(briefing, core.now())) : c.json(briefing)
  })
  api.get('/events', (c) => {
    const q = c.req.query()
    const events: EventView[] = core.events.list({
      after: number(q.after),
      before: number(q.before),
      since: time(q.since),
      actor: authorId(q.actor),
      limit: Math.min(number(q.limit) ?? 100, 1000),
    })
    return c.json({ events })
  })

  /**
   * With wait, answers once per item, so a script can loop on it even while its
   * agent leaves something for later. Without, lists all that is not dealt with.
   */
  api.get('/inbox', async (c) => {
    const { actor } = c.var
    const after = number(c.req.query('after'))
    const all = c.req.query('all') === 'true'
    const wait = Math.min(number(c.req.query('wait')) ?? 0, 50)
    const read = (): InboxItem[] => core.events.inbox(actor, { unreadOnly: !all, unseenOnly: wait > 0, after })
    let items = read()
    if (!items.length && wait > 0) {
      const release = hold(actor.id)
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          stop()
          c.req.raw.signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, wait * 1000)
        const stop = core.bus.subscribe((m) => {
          if (m.type === 'event' && m.notified.includes(actor.id)) done()
          if (m.type === 'signed_out' && m.member_id === actor.id) done()
        })
        c.req.raw.signal.addEventListener('abort', done)
      })
      release()
      items = read()
    }
    core.events.markSeen(actor, { ids: items.map((i) => i.id) })
    return c.req.query('format') === 'text' ? c.text(renderInbox(items, core.now(), wait > 0)) : c.json({ items })
  })
  api.post('/inbox/read', async (c) => {
    const { actor } = c.var
    const { ids, ...by } = await body(c, contract.MarkRead)
    // An agent that clears everything means what it was shown. The human sees the list change as it happens.
    return c.json({ marked: ids ? core.events.clear(actor, ids) : core.events.markRead(actor, { ...by, shown: actor.role === 'agent' }) })
  })

  /**
   * What happens, as it happens. Nothing is replayed after a gap: "ready" tells
   * the web app to load everything again, and agents have their inbox.
   */
  api.get('/stream', (c) => {
    const { actor } = c.var
    const release = hold(actor.id)
    c.header('X-Accel-Buffering', 'no')
    return streamSSE(c, async (stream) => {
      let open = true
      let wake = () => {}
      const pending: Array<{ event: string; data: string }> = []
      const end = () => {
        open = false
        pending.length = 0
        unsubscribe()
        release()
        wake()
      }
      const push = (message: (typeof pending)[number]) => {
        // A viewer that stopped reading must not use up the server's memory.
        if (pending.length >= MAX_BACKLOG) return end()
        pending.push(message)
        wake()
      }
      const unsubscribe = core.bus.subscribe((m) => {
        if (m.type === 'event') {
          push({ event: 'activity', data: JSON.stringify({ event: m.event, for_you: m.notified.includes(actor.id) }) })
        } else if (m.type === 'presence') {
          push({ event: 'presence', data: JSON.stringify({ member_id: m.member_id }) })
        } else if (m.member_id === actor.id) end()
      })
      stream.onAbort(end)
      try {
        await stream.writeSSE({ event: 'ready', data: '{}' })
        while (open) {
          const next = pending.shift()
          if (next) {
            // Access can end at any time, so it is checked before anything is shown.
            if (!identify(c)) break
            await stream.writeSSE(next)
            continue
          }
          let timer: NodeJS.Timeout
          const idle = await new Promise<boolean>((resolve) => {
            wake = () => resolve(false)
            timer = setTimeout(() => resolve(true), 25_000)
          })
          clearTimeout(timer!)
          if (idle) {
            if (!identify(c)) break
            core.members.touch(actor.id)
            await stream.writeSSE({ event: 'ping', data: '{}' })
          }
        }
      } finally {
        end()
      }
    })
  })

  api.all('*', () => {
    throw notFound('That address is')
  })
  app.route('/api/v1', api)

  // ---- Web app -------------------------------------------------------------

  /** Drawings come from agents, so they are served inert: no scripts, no network. */
  app.get('/avatars/:id', (c) => {
    if (!identify(c)) throw new AppError(401, 'sign_in', 'Sign in first.')
    const drawing = core.members.avatarDrawing(c.req.param('id'))
    if (!drawing) throw notFound('Avatar')
    return c.body(drawing, 200, {
      'Content-Type': 'image/svg+xml',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=31536000, immutable',
    })
  })

  app.get('*', (c) => {
    const file = files?.find(new URL(c.req.url).pathname)
    if (!file) return c.text('Not found', 404)
    if (c.req.header('if-none-match') === file.etag) return c.body(null, 304)
    return c.body(file.body, 200, { 'Content-Type': file.type, 'Cache-Control': file.cache, ETag: file.etag })
  })

  return app
}
