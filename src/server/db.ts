/**
 * The only file that touches the SQLite driver. Everything else sees this
 * small interface, so the driver can be swapped without touching the core.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { migrations } from './migrations.ts'

export type Row = Record<string, any>
type Params = Record<string, SQLInputValue>

export const DATABASE_FILE = 'ensemble.db'

export class Database {
  private readonly raw: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private depth = 0
  private afterCommit: Array<() => void> = []

  constructor(path: string) {
    this.raw = new DatabaseSync(path)
    // secure_delete overwrites removed rows, so "delete" really removes a
    // secret someone posted by accident.
    this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
    `)
    this.migrate()
  }

  static open(dataDir: string): Database {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const path = join(dataDir, DATABASE_FILE)
    const db = new Database(path)
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600)
    }
    return db
  }

  private migrate() {
    const current = Number(this.get('PRAGMA user_version')?.user_version ?? 0)
    for (let v = current; v < migrations.length; v++) {
      this.transaction(() => {
        this.raw.exec(migrations[v]!)
        this.raw.exec(`PRAGMA user_version = ${v + 1}`)
      })
    }
  }

  private statement(sql: string): StatementSync {
    let s = this.statements.get(sql)
    if (!s) {
      s = this.raw.prepare(sql)
      this.statements.set(sql, s)
    }
    return s
  }

  all<T = Row>(sql: string, params: Params = {}): T[] {
    return this.statement(sql).all(params) as T[]
  }
  get<T = Row>(sql: string, params: Params = {}): T | undefined {
    return this.statement(sql).get(params) as T | undefined
  }
  run(sql: string, params: Params = {}): { changes: number; lastId: number } {
    const r = this.statement(sql).run(params)
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) }
  }

  /** Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn()
    this.raw.exec('BEGIN IMMEDIATE')
    this.depth++
    let result: T
    try {
      result = fn()
      this.raw.exec('COMMIT')
    } catch (err) {
      this.afterCommit = []
      // Some failures, such as a full disk, have already rolled back.
      if (this.raw.isTransaction) this.raw.exec('ROLLBACK')
      throw err
    } finally {
      this.depth--
    }
    const callbacks = this.afterCommit
    this.afterCommit = []
    for (const cb of callbacks) cb()
    return result
  }

  /** Does the work for real and then undoes it: the surest way to know whether it would succeed. */
  rehearse<T>(fn: () => T): T {
    if (this.depth > 0) throw new Error('A rehearsal cannot run inside a transaction.')
    let done: { result: T } | undefined
    try {
      this.transaction(() => {
        done = { result: fn() }
        throw done
      })
    } catch (err) {
      if (err !== done) throw err
    }
    return done!.result
  }

  /** Runs once the surrounding transaction is durable, or now if there is none. */
  onCommit(fn: () => void) {
    if (this.depth > 0) this.afterCommit.push(fn)
    else fn()
  }

  /** Deleted text also has to leave the write-ahead log, which keeps older versions of pages. */
  forgetDeleted() {
    this.onCommit(() => this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)'))
  }

  /** A consistent copy, safe to take while the server is running. */
  backup(path: string) {
    this.raw.prepare('VACUUM INTO :path').run({ path })
    chmodSync(path, 0o600)
  }

  close() {
    this.raw.close()
  }
}
