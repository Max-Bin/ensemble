import type { Config } from '../config.ts'
import type { Database } from '../db.ts'
import { Bus, type Ctx } from './base.ts'
import { createBriefing } from './briefing.ts'
import { createEvents } from './events.ts'
import { createGuards } from './guards.ts'
import { createIdentity } from './identity.ts'
import { createDirectory, createMembers } from './members.ts'
import { createNotebook } from './notebook.ts'
import { createNotes } from './notes.ts'
import { createOAuth } from './oauth.ts'
import { createSearch } from './search.ts'
import { createThreads } from './threads.ts'
import { createUpdates } from './updates.ts'
import { createVisits } from './visits.ts'

/** All of Ensemble's rules, with no knowledge of HTTP or MCP. */
export function createCore(db: Database, config: Config, now: () => number = Date.now) {
  const bus = new Bus()
  const ctx: Ctx = { db, config, bus, now }
  const directory = createDirectory(ctx)
  const events = createEvents(ctx, directory)
  const guards = createGuards(ctx)
  const search = createSearch(ctx)
  const members = createMembers(ctx, directory, events, guards)
  const threads = createThreads(ctx, directory, events, guards, search)
  const notes = createNotes(ctx, directory, events, guards, search)
  const identity = createIdentity(ctx, members, directory)
  const oauth = createOAuth(ctx, members)
  const updates = createUpdates(ctx)
  const visits = createVisits(ctx)
  const notebook = createNotebook(ctx, guards)
  const briefings = createBriefing(ctx, members, events, threads, notes, updates, notebook)
  return {
    config, now, bus, members, events, search, threads, notes, identity, oauth, updates, visits, notebook, ...briefings,
    /** Everything inside happens, or none of it does. */
    together: <T>(fn: () => T): T => db.transaction(fn),
    rehearse: <T>(fn: () => T): T => db.rehearse(fn),
  }
}
export type Core = ReturnType<typeof createCore>
