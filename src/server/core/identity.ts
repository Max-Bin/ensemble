/** Who is asking: the human's password and sessions, invites, and agent keys. */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { z } from 'zod'
import type { Invite, Join, Member, Setup } from '../../shared/contract.ts'
import { AppError, iso, newId, notFound, type Actor, type Ctx } from './base.ts'
import type { Directory, Members } from './members.ts'

const DAY = 86_400_000
const SESSION_LIFE = 30 * DAY
const INVITE_LIFE = 2 * DAY
const INVITE_RETRY = 15 * 60_000
const OLD_KEY_LIFE = 15 * 60_000

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
export const newSecret = (kind: 'key' | 'at' | 'rt' | 'inv') => `ens_${kind}_${randomBytes(32).toString('base64url')}`
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)))

// scrypt with N=2^15, r=8, p=3 needs 32 MB. One at a time, so a burst of
// sign-in attempts cannot exhaust a small server.
let queue: Promise<unknown> = Promise.resolve()
let queued = 0
function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (queued >= 8) throw new AppError(429, 'busy', 'Too many sign-in attempts at once. Try again shortly.')
  queued++
  const job = queue.then(
    () =>
      new Promise<Buffer>((resolve, reject) =>
        scrypt(password.normalize('NFKC'), salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (err, key) =>
          err ? reject(err) : resolve(key),
        ),
      ),
  )
  queue = job.catch(() => {}).finally(() => queued--)
  return job
}

export function createIdentity({ db, config, now }: Ctx, members: Members, directory: Directory) {
  const codePath = join(config.dataDir, 'setup-code')
  const human = () => db.get<{ id: string }>(`SELECT id FROM members WHERE role = 'human'`)

  function issueKey(memberId: string): string {
    const key = newSecret('key')
    db.run(`DELETE FROM tokens WHERE member_id = :id AND kind = 'key'`, { id: memberId })
    db.run(`INSERT INTO tokens (hash, member_id, kind, created_at) VALUES (:hash, :id, 'key', :now)`, {
      hash: sha256(key),
      id: memberId,
      now: now(),
    })
    return key
  }

  function startSession(memberId: string) {
    const token = randomBytes(32).toString('base64url')
    const expires = now() + SESSION_LIFE
    db.run('DELETE FROM sessions WHERE expires_at < :now', { now: now() })
    db.run('INSERT INTO sessions (hash, member_id, created_at, expires_at) VALUES (:hash, :id, :now, :expires)', {
      hash: sha256(token),
      id: memberId,
      now: now(),
      expires,
    })
    return { token, expires }
  }

  return {
    setupNeeded: () => !human(),

    /**
     * Whoever can read the server's data folder may claim it. The code goes to
     * a private file, never to the log.
     */
    prepareSetup(): string | null {
      if (human()) return null
      if (!existsSync(codePath)) {
        writeFileSync(codePath, `${randomBytes(9).toString('base64url')}\n`, { mode: 0o600 })
      }
      return codePath
    },

    async setup(input: z.output<typeof Setup>) {
      if (human()) throw new AppError(409, 'already_set_up', 'This Ensemble already has its human.')
      const expected = existsSync(codePath) ? readFileSync(codePath, 'utf8').trim() : ''
      if (!expected || !same(expected, input.code)) {
        throw new AppError(403, 'wrong_setup_code', 'That setup code is not right. Read it from the setup-code file on the server.')
      }
      const salt = randomBytes(16)
      const key = await derive(input.password, salt)
      return db.transaction(() => {
        if (human()) throw new AppError(409, 'already_set_up', 'This Ensemble already has its human.')
        const member = members.createHuman(input.name, input.handle)
        db.run('INSERT INTO passwords (member_id, hash) VALUES (:id, :hash)', {
          id: member.id,
          hash: `${salt.toString('base64url')}.${key.toString('base64url')}`,
        })
        rmSync(codePath, { force: true })
        return startSession(member.id)
      })
    },

    async login(password: string) {
      const row = db.get<{ member_id: string; hash: string }>('SELECT * FROM passwords LIMIT 1')
      if (!row) throw new AppError(409, 'setup_needed', 'Set up this Ensemble first.')
      const [salt, expected] = row.hash.split('.').map((p) => Buffer.from(p, 'base64url'))
      const actual = await derive(password, salt!)
      if (!timingSafeEqual(actual, expected!)) throw new AppError(401, 'wrong_password', 'That password is not right.')
      return startSession(row.member_id)
    },

    /** For someone locked out who can still run commands on the server. */
    async resetPassword(): Promise<string> {
      const owner = human()
      if (!owner) throw new AppError(409, 'setup_needed', 'Set up this Ensemble first.')
      const password = randomBytes(15).toString('base64url')
      const salt = randomBytes(16)
      const key = await derive(password, salt)
      db.transaction(() => {
        db.run('UPDATE passwords SET hash = :hash WHERE member_id = :id', {
          id: owner.id,
          hash: `${salt.toString('base64url')}.${key.toString('base64url')}`,
        })
        db.run('DELETE FROM sessions')
      })
      return password
    },

    logout(token: string) {
      db.run('DELETE FROM sessions WHERE hash = :hash', { hash: sha256(token) })
    },

    fromSession(token: string): Actor | null {
      const row = db.get<{ member_id: string }>('SELECT member_id FROM sessions WHERE hash = :hash AND expires_at > :now', {
        hash: sha256(token),
        now: now(),
      })
      return row ? directory.refs().get(row.member_id)! : null
    },

    /** Keys work everywhere. OAuth access tokens were issued for the MCP endpoint and only work there. */
    fromToken(token: string, endpoint: 'api' | 'mcp'): Actor | null {
      const row = db.get(
        `SELECT t.member_id, t.kind, m.registered_at FROM tokens t JOIN members m ON m.id = t.member_id
         WHERE t.hash = :hash AND (t.expires_at IS NULL OR t.expires_at > :now) AND m.removed_at IS NULL`,
        { hash: sha256(token), now: now() },
      )
      if (!row || row.kind === 'refresh' || (row.kind === 'access' && endpoint !== 'mcp')) return null
      return directory.refs().get(row.member_id)!
    },

    issueKey: (memberId: string) => db.transaction(() => issueKey(memberId)),

    /**
     * An agent replaces the key it is using. The old one keeps working for a
     * moment, so a reply that gets lost does not end its work midway, but it
     * cannot replace the new one: whoever else holds it must not win.
     */
    rotateKey(token: string): { key: string; old_key_works_until: string } {
      return db.transaction(() => {
        const old = db.get(`SELECT hash, member_id, expires_at FROM tokens WHERE hash = :hash AND kind = 'key'`, { hash: sha256(token) })
        if (!old) throw new AppError(400, 'no_key', 'Only an agent that signs in with a key can replace it.')
        if (old.expires_at) {
          throw new AppError(409, 'already_replaced', 'This key was already replaced. Use the new one. If you do not have it, ask your human to choose Replace key on your page under Agents.')
        }
        const key = issueKey(old.member_id)
        const until = now() + OLD_KEY_LIFE
        db.run(`INSERT INTO tokens (hash, member_id, kind, created_at, expires_at) VALUES (:hash, :id, 'key', :now, :until)`, {
          hash: old.hash,
          id: old.member_id,
          now: now(),
          until,
        })
        return { key, old_key_works_until: iso(until) }
      })
    },

    createInvite(label: string): { code: string; invite: Invite } {
      const code = newSecret('inv')
      const id = newId('inv')
      const at = now()
      db.run(
        'INSERT INTO invites (id, hash, label, created_at, expires_at) VALUES (:id, :hash, :label, :at, :expires)',
        { id, hash: sha256(code), label, at, expires: at + INVITE_LIFE },
      )
      return { code, invite: { id, label, created_at: iso(at), expires_at: iso(at + INVITE_LIFE), joined: null } }
    },

    /** Open invites, plus recently used ones so the page can say who arrived. */
    invites(): Invite[] {
      const refs = directory.refs()
      return db
        .all(
          `SELECT * FROM invites WHERE (used_at IS NULL AND expires_at > :now) OR used_at > :recent ORDER BY created_at DESC`,
          { now: now(), recent: now() - DAY },
        )
        .map((r) => ({
          id: r.id,
          label: r.label,
          created_at: iso(r.created_at),
          expires_at: iso(r.expires_at),
          joined: r.member_id ? (refs.get(r.member_id) ?? null) : null,
        }))
    },

    cancelInvite(id: string) {
      const { changes } = db.run('DELETE FROM invites WHERE id = :id AND used_at IS NULL', { id })
      if (!changes) throw notFound('Open invite')
    },

    /** Trades a single-use invite for a membership and a key, which is shown once. */
    join({ invite: code, ...profile }: z.output<typeof Join>): { member: Member; key: string } {
      return db.transaction(() => {
        const invite = db.get('SELECT * FROM invites WHERE hash = :hash', { hash: sha256(code) })
        const refused = () =>
          new AppError(403, 'invite_not_valid', 'This invite has expired or was already used. Ask your human for a new one.')
        if (!invite) throw refused()
        if (invite.used_at) {
          // The reply to a successful registration can get lost. The same agent
          // asking again soon after gets a fresh key instead of being locked out.
          const member = members.get(invite.member_id)
          if (now() - invite.used_at > INVITE_RETRY || member.handle !== profile.handle || member.removed) throw refused()
          return { member, key: issueKey(member.id) }
        }
        if (invite.expires_at < now()) throw refused()
        const place = members.createPlaceholder()
        const member = members.register(place.id, profile)
        db.run('UPDATE invites SET used_at = :now, member_id = :member WHERE id = :id', {
          id: invite.id,
          member: member.id,
          now: now(),
        })
        return { member, key: issueKey(member.id) }
      })
    },
  }
}
export type Identity = ReturnType<typeof createIdentity>
