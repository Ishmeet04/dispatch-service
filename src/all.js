// Process entry that runs the API AND the worker in one container, for hosts that limit the
// number of services (Railway's Free plan allows 3: this one, PostgreSQL and Redis).
// They stay two separate Node processes, so dispatch still never runs inside an HTTP request
// and each keeps its own pools and graceful shutdown. If either one stops, the other is asked
// to stop too and this process exits with the first exit code, so the host restarts the whole
// container instead of running half an app.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { log } from './log.js'

const NAMES = { './server.js': 'api', './worker.js': 'worker' }
const children = Object.entries(NAMES).map(([file, name]) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { stdio: 'inherit' })
  child.name = name
  return child
})
const alive = child => child.exitCode === null && child.signalCode === null

let stopping = false
function stopAll() {
  if (stopping) return
  stopping = true
  // Always SIGTERM: on Ctrl+C the children already got SIGINT from the terminal, and a second
  // SIGINT would bypass their graceful shutdown.
  for (const child of children) if (alive(child)) child.kill('SIGTERM')
  setTimeout(() => {
    for (const child of children) if (alive(child)) child.kill('SIGKILL')
  }, 20_000).unref()
}
process.on('SIGTERM', stopAll)
process.on('SIGINT', stopAll)

let code = null
let running = children.length
function exited(child, exitCode) {
  if (child.done) return // 'error' and 'exit' can both arrive for one child
  child.done = true
  code ??= exitCode
  if (!stopping) {
    log.error('process stopped, stopping the container', { process: child.name, code: exitCode })
    stopAll()
  }
  running -= 1
  if (running === 0) process.exit(code)
}
for (const child of children) {
  child.once('exit', (exitCode, signal) => exited(child, exitCode ?? (signal ? 1 : 0)))
  child.once('error', err => {
    log.error('process failed to start', { process: child.name, code: err.code })
    exited(child, 1)
  })
}
