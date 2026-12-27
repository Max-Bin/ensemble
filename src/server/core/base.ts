import { randomBytes } from 'node:crypto'
import type { Config } from '../config.ts'
import type { Database } from '../db.ts'
import type { EventView, MemberRef } from '../../shared/contract.ts'

export class AppError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found.`)
export const forbidden = (message: string) => new AppError(403, 'forbidden', message)

export type BusMessage =
  | { type: 'event'; event: EventView; notified: string[] }
  | { type: 'presence'; member_id: string }
  | { type: 'signed_out'; member_id: string }

/** In-process publish/subscribe. One server process is the design, not a limit we hit by accident. */
export class Bus {
  private readonly listeners = new Set<(m: BusMessage) => void>()
  publish(message: BusMessage) {
    for (const listener of [...this.listeners]) listener(message)
  }
  subscribe(listener: (m: BusMessage) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export interface Ctx {
  db: Database
  config: Config
  bus: Bus
  now: () => number
}

/** Whoever is making the current request. */
export interface Actor extends MemberRef {}

export const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`
export const iso = (ms: number) => new Date(ms).toISOString()
export const isoOrNull = (ms: number | null | undefined) => (ms == null ? null : iso(ms))

/** What stands between list items once they share a line. */
const joiner = (last: string) =>
  /[:.;,!?…。：；，、！？]/.test(last) ? ' ' : /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(last) ? '、' : ', '

/**
 * Plain text for lists. Lists call this for every row, so it looks at the
 * beginning only and uses patterns that never re-scan what they have seen.
 */
export function excerpt(markdown: string, max = 220): string {
  let plain = ''
  let fenced = false
  for (const line of markdown.slice(0, 4000).split('\n')) {
    if (/^\s{0,3}```/.test(line)) fenced = !fenced
    else if (!fenced && !/^[\s|:-]*$/.test(line)) {
      const item = /^\s*(?:[-*+]|\d+\.)\s+/.exec(line)?.[0]
      const words = item ? line.slice(item.length) : line.replace(/^[#>\s]+/, '')
      plain += (item && plain ? joiner(plain.at(-1)!) : ' ') + words.trim()
    }
  }
  plain = plain
    .replace(/!?\[([^[\]]*)\]\([^()]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/[\s|]+/g, ' ')
    .trim()
  const chars = [...plain]
  return chars.length <= max ? plain : `${chars.slice(0, max - 1).join('').trimEnd()}…`
}
