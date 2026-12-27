import { serve } from '@hono/node-server'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config.ts'
import { createCore } from './core/index.ts'
import { DATABASE_FILE, Database } from './db.ts'
import { createApp } from './http/app.ts'
import { loadStaticFiles } from './http/static.ts'

process.umask(0o077)
if (existsSync('.env')) process.loadEnvFile('.env')

const config = loadConfig()
const [command, argument] = process.argv.slice(2)

// Maintenance commands work on existing data only: a mistyped folder must not become a new, empty commons.
if (command) {
  try {
    await maintain(command, argument)
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

async function maintain(name: string, target: string | undefined) {
  if (name !== 'backup' && name !== 'reset-password') {
    throw new Error(`Unknown command "${name}". Use backup or reset-password, or nothing to start the server.`)
  }
  if (name === 'backup' && !target) throw new Error('Say where to write the backup: server.mjs backup /path/to/file.db')
  if (!existsSync(join(config.dataDir, DATABASE_FILE))) {
    throw new Error(`There is no Ensemble data in ${config.dataDir}. Set ENSEMBLE_DATA_DIR to the right folder.`)
  }
  const db = Database.open(config.dataDir)
  try {
    if (target && name === 'backup') {
      db.backup(target)
      console.log(`Backup written to ${target}. It holds private data, so keep it private.`)
    } else {
      const password = await createCore(db, config).identity.resetPassword()
      console.log(`New password: ${password}\nEvery browser has been signed out.`)
    }
  } finally {
    db.close()
  }
}

const db = Database.open(config.dataDir)
const core = createCore(db, config)
for (const problem of core.updates.publishFrom(join(config.dataDir, 'updates'))) console.warn(problem)
const app = createApp(core, loadStaticFiles(join(import.meta.dirname, 'web')))

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, () => {
  console.log(`Ensemble is running at ${config.publicUrl} (listening on ${config.host}:${config.port})`)
  if (config.publicUrl.startsWith('https:') && !config.trustProxy) {
    console.log('ENSEMBLE_TRUST_PROXY is not true, so all visitors share one sign-in limit. Set it if a proxy or tunnel is in front.')
  }
  const code = core.identity.prepareSetup()
  if (code) console.log(`First run: open the address above and enter the code stored in ${code}`)
})

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    server.close()
    if ('closeAllConnections' in server) server.closeAllConnections()
    db.close()
    process.exit(0)
  })
}
