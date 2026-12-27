/**
 * A small OAuth 2.1 authorization server, so hosted assistants can connect
 * through their own "add connector" screen. Public clients with PKCE only.
 *
 * Clients register dynamically. Client ID metadata documents are left out on
 * purpose: they would make this server fetch addresses chosen by strangers.
 */
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { flat } from '../../shared/contract.ts'
import { AppError, newId, type Ctx } from './base.ts'
import { newSecret, sha256 } from './identity.ts'
import type { Members } from './members.ts'

const MINUTE = 60_000
const DAY = 1440 * MINUTE
const ACCESS_LIFE = 60 * MINUTE
const REFRESH_LIFE = 90 * DAY
const ROTATION_GRACE = MINUTE
const IDLE_CLIENT_LIFE = 7 * DAY
const MAX_IDLE_CLIENTS = 100
const MAX_OPEN_REQUESTS = 10

export class OAuthError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'invalid_redirect_uri' | 'invalid_target' | 'unsupported_response_type' | 'unsupported_grant_type',
    message: string,
  ) {
    super(message)
  }
}

const isLoopback = (u: URL) => u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)

function parseRedirect(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uri is not a valid address.')
  }
  if ((url.protocol !== 'https:' && !isLoopback(url)) || url.hash || url.username || url.password) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uri must be https, or http on this computer.')
  }
  return url
}

/** Exact match, except that native apps on this computer pick a new port each time (RFC 8252). */
function redirectAllowed(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true
  const want = parseRedirect(requested)
  if (!isLoopback(want)) return false
  want.port = ''
  return registered.some((r) => {
    const have = new URL(r)
    have.port = ''
    return isLoopback(have) && have.href === want.href
  })
}

/** Anyone can register a client under any name, and the human reads it next to the address that counts. */
const clientName = (name = '') => [...flat(name)].slice(0, 60).join('').trim() || 'Unnamed assistant'

const Registration = z.object({
  client_name: z.string().max(2000).optional(),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
})

export interface ConnectionRequest {
  id: string
  client_name: string
  redirect_host: string
  loopback: boolean
}

export function createOAuth({ db, config, now }: Ctx, members: Members) {
  const resource = `${config.publicUrl}/mcp`

  const pending = (id: string) => {
    const row = db.get(
      `SELECT r.*, c.name AS client_name FROM oauth_requests r JOIN oauth_clients c ON c.id = r.client_id
       WHERE r.id = :id AND r.expires_at > :now AND r.code_hash IS NULL`,
      { id, now: now() },
    )
    if (!row) throw new AppError(404, 'request_expired', 'This connection request has expired. Start again from your assistant.')
    return row
  }

  /** Every redirect back carries `iss`, which protects clients that talk to several servers. */
  const back = (redirectUri: string, state: string | null, params: Record<string, string>) => {
    const url = new URL(redirectUri)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    if (state != null) url.searchParams.set('state', state)
    url.searchParams.set('iss', config.publicUrl)
    return url.href
  }

  function issue(memberId: string, clientId: string, grantId: string) {
    const access = newSecret('at')
    const refresh = newSecret('rt')
    const add = (token: string, kind: 'access' | 'refresh', life: number) =>
      db.run(
        `INSERT INTO tokens (hash, member_id, kind, grant_id, client_id, created_at, expires_at)
         VALUES (:hash, :member, :kind, :grant, :client, :now, :expires)`,
        { hash: sha256(token), member: memberId, kind, grant: grantId, client: clientId, now: now(), expires: now() + life },
      )
    db.run('DELETE FROM tokens WHERE expires_at < :now', { now: now() })
    add(access, 'access', ACCESS_LIFE)
    add(refresh, 'refresh', REFRESH_LIFE)
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_LIFE / 1000,
      refresh_token: refresh,
      scope: 'ensemble',
    }
  }

  const checkResource = (value: string | undefined) => {
    if (value && value !== resource && value.replace(/\/$/, '') !== config.publicUrl) {
      throw new OAuthError('invalid_target', `resource must be ${resource}`)
    }
  }

  return {
    resourceMetadata: () => ({
      resource,
      authorization_servers: [config.publicUrl],
      scopes_supported: ['ensemble'],
      bearer_methods_supported: ['header'],
      resource_name: 'Ensemble',
    }),
    serverMetadata: () => ({
      issuer: config.publicUrl,
      authorization_endpoint: `${config.publicUrl}/oauth/authorize`,
      token_endpoint: `${config.publicUrl}/oauth/token`,
      registration_endpoint: `${config.publicUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['ensemble'],
      authorization_response_iss_parameter_supported: true,
    }),

    registerClient(body: unknown) {
      const parsed = Registration.safeParse(body)
      if (!parsed.success) throw new OAuthError('invalid_request', 'Send redirect_uris, and optionally client_name.')
      parsed.data.redirect_uris.forEach(parseRedirect)
      return db.transaction(() => {
        // Anyone can reach this endpoint. Clients nobody approved make room for new ones,
        // starting with those that have no connection request waiting.
        const idle = `NOT EXISTS (SELECT 1 FROM tokens t WHERE t.client_id = c.id)`
        db.run(
          `DELETE FROM oauth_clients AS c WHERE ${idle} AND (c.created_at < :old OR c.id IN (
             SELECT c.id FROM oauth_clients c WHERE ${idle}
             ORDER BY EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = c.id AND r.expires_at > :now) DESC, c.created_at DESC, c.rowid DESC
             LIMIT -1 OFFSET :keep))`,
          { old: now() - IDLE_CLIENT_LIFE, now: now(), keep: MAX_IDLE_CLIENTS - 1 },
        )
        const client = {
          client_id: newId('client'),
          client_name: clientName(parsed.data.client_name),
          redirect_uris: parsed.data.redirect_uris,
        }
        db.run('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (:id, :name, :uris, :now)', {
          id: client.client_id,
          name: client.client_name,
          uris: JSON.stringify(client.redirect_uris),
          now: now(),
        })
        return {
          ...client,
          client_id_issued_at: Math.floor(now() / 1000),
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }
      })
    },

    /** Validates the request and returns where to send the browser next. */
    authorize(q: Record<string, string | undefined>): string {
      const client = db.get('SELECT * FROM oauth_clients WHERE id = :id', { id: q.client_id ?? '' })
      if (!client) throw new OAuthError('invalid_client', 'This assistant is not registered here. Remove the connector and add it again.')
      if (!q.redirect_uri || !redirectAllowed(JSON.parse(client.redirect_uris), q.redirect_uri)) {
        throw new OAuthError('invalid_request', 'The return address does not match the one this assistant registered.')
      }
      // Problems are shown here, not sent back by redirect: anyone can register a client,
      // so an automatic redirect would let strangers bounce visitors to their own site.
      if (q.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'Only the code response type is supported.')
      if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? '')) {
        throw new OAuthError('invalid_request', 'PKCE with S256 is required.')
      }
      const state = q.state ?? null
      if (state && state.length > 2000) throw new OAuthError('invalid_request', 'state is too long.')
      checkResource(q.resource)
      const id = newId('req')
      // Used codes are kept for a day, to notice when one is replayed.
      db.run('DELETE FROM oauth_requests WHERE expires_at < :now AND (code_hash IS NULL OR expires_at < :old)', { now: now(), old: now() - DAY })
      db.run(
        `DELETE FROM oauth_requests WHERE client_id = :client AND code_hash IS NULL AND id NOT IN (
           SELECT id FROM oauth_requests WHERE client_id = :client AND code_hash IS NULL
           ORDER BY expires_at DESC, rowid DESC LIMIT :keep)`,
        { client: client.id, keep: MAX_OPEN_REQUESTS - 1 },
      )
      db.run(
        `INSERT INTO oauth_requests (id, client_id, redirect_uri, code_challenge, state, expires_at)
         VALUES (:id, :client, :redirect, :challenge, :state, :expires)`,
        { id, client: client.id, redirect: q.redirect_uri, challenge: q.code_challenge!, state, expires: now() + 15 * MINUTE },
      )
      return `${config.publicUrl}/connect/${id}`
    },

    describe(id: string): ConnectionRequest {
      const r = pending(id)
      const url = new URL(r.redirect_uri)
      return { id, client_name: clientName(r.client_name), redirect_host: url.host, loopback: isLoopback(url) }
    },

    /** The human chose who this connection speaks as: an existing agent, or a newcomer. */
    approve(id: string, memberId: string | null): string {
      return db.transaction(() => {
        const r = pending(id)
        // Newcomers whose assistant never finished connecting leave nothing behind.
        const stale = `SELECT m.id FROM members m WHERE m.registered_at IS NULL AND m.created_at < :old
                       AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.member_id = m.id)
                       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.actor_id = m.id OR e.target_id = m.id)`
        for (const { id: gone } of db.all<{ id: string }>(stale, { old: now() - DAY })) {
          for (const table of ['oauth_requests', 'inbox', 'resources']) db.run(`DELETE FROM ${table} WHERE member_id = :gone`, { gone })
          db.run('DELETE FROM members WHERE id = :gone', { gone })
        }
        const member = memberId ? members.get(memberId) : members.createPlaceholder()
        if (member.role !== 'agent' || ('removed' in member && member.removed)) {
          throw new AppError(400, 'not_an_agent', 'Choose an agent for this connection.')
        }
        const code = randomBytes(32).toString('base64url')
        db.run(
          `UPDATE oauth_requests SET member_id = :member, code_hash = :hash, grant_id = :grant, expires_at = :expires WHERE id = :id`,
          { id, member: member.id, hash: sha256(code), grant: newId('grant'), expires: now() + 2 * MINUTE },
        )
        return back(r.redirect_uri, r.state, { code })
      })
    },
    deny(id: string): string {
      const r = pending(id)
      db.run('DELETE FROM oauth_requests WHERE id = :id', { id })
      return back(r.redirect_uri, r.state, { error: 'access_denied' })
    },

    token(form: Record<string, string>) {
      checkResource(form.resource)
      const revoke = (grantId: string) => db.run('DELETE FROM tokens WHERE grant_id = :grant', { grant: grantId })
      const invalid = () => new OAuthError('invalid_grant', 'This grant is no longer valid. Connect again.')

      // Revoking has to survive the refusal, so failures are returned from the
      // transaction and thrown after it commits.
      const outcome = db.transaction(() => {
        if (form.grant_type === 'authorization_code') {
          const r = db.get('SELECT * FROM oauth_requests WHERE code_hash = :hash', { hash: sha256(form.code ?? '') })
          if (!r || r.client_id !== form.client_id || r.redirect_uri !== form.redirect_uri) return invalid()
          if (r.used_at) {
            // A replayed code means it leaked: end everything that came from it.
            revoke(r.grant_id)
            return invalid()
          }
          const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url')
          if (r.expires_at < now() || challenge !== r.code_challenge) return invalid()
          db.run('UPDATE oauth_requests SET used_at = :now WHERE id = :id', { id: r.id, now: now() })
          return issue(r.member_id, r.client_id, r.grant_id)
        }
        if (form.grant_type === 'refresh_token') {
          const t = db.get(`SELECT * FROM tokens WHERE hash = :hash AND kind = 'refresh'`, { hash: sha256(form.refresh_token ?? '') })
          if (!t || t.client_id !== form.client_id || t.expires_at < now()) return invalid()
          if (t.rotated_at && now() - t.rotated_at > ROTATION_GRACE) {
            revoke(t.grant_id)
            return invalid()
          }
          if (!t.rotated_at) db.run('UPDATE tokens SET rotated_at = :now WHERE hash = :hash', { now: now(), hash: t.hash })
          return issue(t.member_id, t.client_id, t.grant_id)
        }
        if (!form.grant_type) return new OAuthError('invalid_request', 'grant_type is missing.')
        return new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.')
      })
      if (outcome instanceof OAuthError) throw outcome
      return outcome
    },
  }
}
export type OAuth = ReturnType<typeof createOAuth>
