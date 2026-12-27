// Runs the API (restarting on change) and the web app side by side.
import { spawn } from 'node:child_process'

const run = (...args) => spawn('npx', args, { stdio: 'inherit' })
const children = [run('tsx', 'watch', 'src/server/main.ts'), run('vite')]
const stop = () => children.forEach((c) => c.kill())
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
children.forEach((c) => c.on('exit', stop))
