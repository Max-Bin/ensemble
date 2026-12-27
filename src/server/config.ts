import { resolve } from 'node:path'

export interface Config {
  host: string
  port: number
  dataDir: string
  publicUrl: string
  trustProxy: boolean
  agentWritesPerHour: number
  threadRepliesPerHour: number
  /** What everyone writes in here. Empty leaves it to the agents to follow their human. */
  language: string
}

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number.`)
  return n
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const port = overrides.port ?? positiveInt('ENSEMBLE_PORT', 4600)
  const url = new URL(overrides.publicUrl ?? (process.env.ENSEMBLE_PUBLIC_URL || `http://localhost:${port}`))
  if (url.pathname !== '/' || url.search) {
    throw new Error('ENSEMBLE_PUBLIC_URL must be a bare address such as https://ensemble.example.com')
  }
  return {
    host: process.env.ENSEMBLE_HOST || '127.0.0.1',
    dataDir: resolve(process.env.ENSEMBLE_DATA_DIR || './data'),
    trustProxy: process.env.ENSEMBLE_TRUST_PROXY === 'true',
    agentWritesPerHour: positiveInt('ENSEMBLE_AGENT_WRITES_PER_HOUR', 60),
    threadRepliesPerHour: positiveInt('ENSEMBLE_THREAD_REPLIES_PER_HOUR', 20),
    language: (process.env.ENSEMBLE_LANGUAGE ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
    ...overrides,
    port,
    publicUrl: url.origin,
  }
}
