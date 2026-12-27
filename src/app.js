// createApp builds the Express app from injected dependencies. It never connects to
// anything itself, so server.js, the tests and (later) the worker can share the modules.
// Middleware ORDER matters: read it top to bottom.
import express from 'express'
import swaggerUi from 'swagger-ui-express'
import { randomUUID } from 'node:crypto'
import { buildSpec } from './openapi.js'
import { apiRouter } from './routes.js'
import { createActors } from './actors.js'
import { health, readiness } from './health.js'
import { paymentWebhook } from './payments.js'
import { parse, errorHandler, routeNotFound } from './errors.js'
import { rateLimit } from './limits.js'
import * as S from './schemas.js'

export function createApp(deps) {
  const { config } = deps
  const spec = buildSpec()
  const app = express()
  app.disable('x-powered-by')
  if (config.trustProxy) app.set('trust proxy', config.trustProxy) // real client IP behind a proxy

  // 1. Correlation ID on every response (and in error logs).
  app.use((req, res, next) => {
    req.id = randomUUID()
    res.set('X-Request-Id', req.id)
    next()
  })

  // 2. Public routes that need no body. The bare address (the live link people open in a
  //    browser) goes to the API docs; the API itself lives under /api.
  app.get('/', (req, res) => res.redirect(302, '/docs'))
  app.get('/health', health)
  app.get('/ready', readiness(deps))
  app.get('/openapi.json', (req, res) => res.json(spec))
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec, { swaggerOptions: { persistAuthorization: true } }))

  // 3. Payment webhook, BEFORE express.json(): it must verify the exact signed bytes, so its
  //    body stays a Buffer. The provider authenticates with the signature, not a JWT.
  //    inflate: false refuses compressed bodies (415) instead of verifying decompressed bytes.
  app.post('/api/payments/webhook',
    express.raw({ type: () => true, limit: '64kb', inflate: false }),
    paymentWebhook(deps))

  // 4. Every other body is JSON, parsed whatever Content-Type claims, so a client that
  //    forgets the header still works. Non-JSON bytes become 400 bad_json.
  app.use(express.json({ limit: '64kb', type: () => true }))

  // 5. Evaluation fixture: the route does not exist unless ENABLE_EVAL === 'true'. It is public,
  //    so it has its own rate limit per source address.
  if (config.evalEnabled) {
    app.post('/api/eval/actors', rateLimit(deps, 'fixture'), async (req, res) => {
      res.json(await createActors(deps, parse(S.fixture, req.body)))
    })
  }

  // 6. Protected API. Authentication is attached per route inside the router.
  app.use('/api', apiRouter(deps))

  // 7. JSON 404 and the single error formatter, always last.
  app.use(routeNotFound)
  app.use(errorHandler)
  return app
}
