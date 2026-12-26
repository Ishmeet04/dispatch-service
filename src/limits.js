// Rate limits (bonus, workbook p. 25). One token bucket per route group and actor (or source
// IP for the public fixture), stored in a Redis hash and updated by ONE Lua script: Redis runs
// a script atomically, so two API processes can never both spend the last token, and the
// script reads Redis TIME, so API servers with different clocks agree.
//
// Only routes a client can hammer are limited. Orders, status changes, offers, accepts and the
// payment webhook are not: a load test of the dispatch path must never be throttled.
import { HttpError } from './errors.js'
import { log } from './log.js'

export const LIMITS = Object.freeze({
  // A rider pings every 5 s = 12 per minute; 120 leaves ten times that headroom.
  ping: { perMinute: 120, burst: 120, by: 'actor', what: 'location updates' },
  support: { perMinute: 60, burst: 60, by: 'actor', what: 'support questions' },
  stream: { perMinute: 60, burst: 30, by: 'actor', what: 'new tracking streams' },
  // Generous on purpose: an automated test suite creates actors for every case. ENABLE_EVAL
  // is the real protection; this only stops a runaway script.
  fixture: { perMinute: 300, burst: 300, by: 'ip', what: 'fixture requests' },
})
const IDLE_MS = 120_000 // an idle bucket refills completely within 60 s, so it can expire after 120 s

// KEYS[1] the bucket; ARGV: capacity, refill per second, idle expiry in ms.
// Refill for the time elapsed, spend one token if there is one, save, and say how long until
// the next token if there was none.
const TAKE = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) + tonumber(clock[2]) / 1000000
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local saved = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(saved[1]) or capacity
local at = tonumber(saved[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - at) * rate)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', tostring(now))
redis.call('PEXPIRE', KEYS[1], ARGV[3])
local wait = 0
if allowed == 0 then wait = math.ceil((1 - tokens) / rate) end
return { allowed, math.floor(tokens), wait }`

const defined = new WeakSet()
// Returns [allowed (1 or 0), whole tokens left, seconds until the next token].
export function take(redis, key, { burst, perMinute }) {
  if (!defined.has(redis)) {
    redis.defineCommand('takeToken', { numberOfKeys: 1, lua: TAKE }) // EVALSHA after the first call
    defined.add(redis)
  }
  return redis.takeToken(key, burst, perMinute / 60, IDLE_MS)
}

// Express middleware for one group. Mount it AFTER authentication for per-actor groups.
export function rateLimit({ redis, config }, group) {
  const rule = LIMITS[group]
  return async function limit(req, res, next) {
    if (!config.rateLimits) return next()
    const subject = rule.by === 'ip' ? req.ip : req.actor.id
    let allowed
    let wait
    try {
      [allowed, , wait] = await take(redis, `${config.ns}:rl:${group}:${subject}`, rule)
    } catch (err) {
      // Fail open: a Redis hiccup must not turn into an outage of the route it protects.
      log.warn('rate limit unavailable', { group, code: err.code ?? err.name })
      return next()
    }
    if (allowed === 1) return next()
    res.set('Retry-After', String(Math.max(1, wait)))
    next(new HttpError(429, 'rate_limited', `Too many ${rule.what}. Retry in ${Math.max(1, wait)} s.`))
  }
}
