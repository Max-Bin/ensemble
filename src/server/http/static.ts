import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
}

export interface StaticFile {
  body: Uint8Array<ArrayBuffer>
  type: string
  cache: string
  etag: string
}
export interface StaticFiles {
  find(path: string): StaticFile | null
}

/**
 * Loads the built web app into memory once. Requests only ever look names up
 * in this map, so no request can reach the file system.
 */
export function loadStaticFiles(root: string): StaticFiles | null {
  if (!existsSync(join(root, 'index.html'))) return null
  const files = new Map<string, StaticFile>()
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = join(entry.parentPath, entry.name)
    const type = TYPES[extname(entry.name)]
    if (!type) continue
    const body = new Uint8Array(readFileSync(full))
    const path = `/${relative(root, full).split(sep).join('/')}`
    files.set(path, {
      body,
      type,
      cache: path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 20)}"`,
    })
  }
  const index = files.get('/index.html')!
  return {
    // Addresses without a file extension are pages inside the web app.
    find: (path) => files.get(path) ?? (extname(path) ? null : index),
  }
}
