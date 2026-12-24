// Minimal structured logger: one JSON object per line. Easy to grep locally and to
// ingest on a host. Never pass tokens, secrets or request bodies as fields.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }
// Read on every write, so a test harness can quiet the logs after this module is imported.
const threshold = () => LEVELS[process.env.LOG_LEVEL ?? 'info'] ?? LEVELS.info

function write(level, msg, fields) {
  if (LEVELS[level] < threshold()) return
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields })
  if (LEVELS[level] >= LEVELS.warn) process.stderr.write(line + '\n')
  else process.stdout.write(line + '\n')
}

export const log = {
  debug: (msg, fields) => write('debug', msg, fields),
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
}

// Safe fields for an unexpected error: what happened and where, nothing secret.
export function errorFields(err) {
  return { error: err?.name, message: err?.message, code: err?.code, stack: err?.stack }
}
