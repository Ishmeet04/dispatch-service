// Read and validate environment variables ONCE, at startup. Every other module receives
// the frozen config object instead of reading process.env, so a typo fails fast and loudly.
import { z } from 'zod'

function isUrl(value) {
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

const Env = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8000),
  DATABASE_URL: z.string().refine(isUrl, 'must be a postgresql:// URL'),
  REDIS_URL: z.string().refine(isUrl, 'must be a redis:// or rediss:// URL'),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters (run: openssl rand -hex 32)'),
  WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters'),
  ENABLE_EVAL: z.string().optional(),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  REDIS_PREFIX: z.string().regex(/^[a-z0-9-]{1,40}$/, 'use lowercase letters, digits and hyphens')
    .default('tomato'),
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  RATE_LIMITS: z.enum(['on', 'off']).default('on'),
})

export function loadConfig(env = process.env) {
  const parsed = Env.safeParse(env)
  if (!parsed.success) {
    // Messages name the variable and the rule, never the value (it may be a secret).
    const problems = parsed.error.issues.map(i => `  ${i.path.join('.')}: ${i.message}`)
    throw new Error('Invalid configuration:\n' + problems.join('\n'))
  }
  const e = parsed.data
  if (e.JWT_SECRET === e.WEBHOOK_SECRET) {
    throw new Error('Invalid configuration:\n  JWT_SECRET and WEBHOOK_SECRET must be different keys')
  }
  return Object.freeze({
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    jwtSecret: e.JWT_SECRET,
    webhookSecret: e.WEBHOOK_SECRET,
    // Only the exact string "true" enables the fixture. The string "false" is truthy in JS.
    evalEnabled: e.ENABLE_EVAL === 'true',
    pgPoolMax: e.PG_POOL_MAX,
    ns: e.REDIS_PREFIX, // prefix for every Redis key and channel this deployment owns
    trustProxy: e.TRUST_PROXY, // proxy hops in front of the API (e.g. 1 on Render/Railway)
    workerConcurrency: e.WORKER_CONCURRENCY, // dispatch jobs one worker process runs at once
    rateLimits: e.RATE_LIMITS === 'on', // token buckets on pings, support, new streams, fixture
  })
}
