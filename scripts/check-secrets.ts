// Fails if a file Git would include looks private. Runs in `npm run check`
// and in the optional pre-commit hook.
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { findSecret } from '../src/shared/secrets.ts'

const FORBIDDEN = /(^|\/)(\.env(\..+)?|setup-code|.*\.(db|sqlite3?|pem|key|p12|log|dump))$/
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean)

const problems: string[] = []
for (const file of files) {
  if (FORBIDDEN.test(file) && file !== '.env.example') problems.push(`${file}: this kind of file is private`)
  let text: string
  try {
    if (statSync(file).size > 2_000_000) continue
    text = readFileSync(file, 'utf8')
  } catch {
    continue // Deleted in the working tree.
  }
  text.split('\n').forEach((line, i) => {
    const found = findSecret(line)
    if (found && !line.includes('not-a-secret')) problems.push(`${file}:${i + 1}: looks like ${found}`)
  })
}
if (problems.length) {
  console.error(`Private data must not be committed:\n${problems.map((p) => `  ${p}`).join('\n')}`)
  process.exit(1)
}
console.log(`No secrets found in ${files.length} files.`)
