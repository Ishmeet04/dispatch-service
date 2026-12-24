// One error shape for every failure:
//   {"error":{"code":"payment_required","message":"Successful payment required"}}
// Validation failures add "details": [{ path, message }] so clients can point at the field.
import { log, errorFields } from './log.js'

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    if (details) this.details = details
  }
}

export const forbidden = (message = 'You do not have access to this resource') =>
  new HttpError(403, 'forbidden', message)
export const notFound = (message = 'Resource not found') => new HttpError(404, 'not_found', message)
export const conflict = (code, message) => new HttpError(409, code, message)

// Validate untrusted input with a Zod schema. A failure becomes 422 with field-level details.
export function parse(schema, value, message = 'Invalid input') {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const details = result.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
  throw new HttpError(422, 'validation_error', message, details)
}

// body-parser tags its errors with a "type". These are client mistakes, not server faults.
const BODY_ERRORS = {
  'entity.parse.failed': [400, 'bad_json', 'Request body is not valid JSON'],
  'entity.too.large': [413, 'payload_too_large', 'Request body is larger than 64kb'],
  'encoding.unsupported': [415, 'unsupported_encoding', 'This Content-Encoding is not accepted'],
  'charset.unsupported': [415, 'unsupported_charset', 'Send the body as UTF-8'],
  'request.aborted': [400, 'request_aborted', 'Request body was not fully received'],
  'request.size.invalid': [400, 'bad_request', 'Request body did not match Content-Length'],
}

// Infrastructure that is down or saturated: tell the client to retry instead of "500 bug".
const UNAVAILABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', '57P01', '57P03', '53300'])
function isUnavailable(err) {
  return UNAVAILABLE.has(err?.code) || err?.name === 'MaxRetriesPerRequestError' ||
    /timeout exceeded when trying to connect/i.test(err?.message ?? '')
}

export function routeNotFound(req, res) {
  res.status(404).json({ error: { code: 'not_found', message: 'Unknown route' } })
}

// Express 5 forwards rejected async handlers here, so routes can simply throw.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err) // mid-stream failure: let Express drop the connection
  let status = 500
  let code = 'internal_error'
  let message = 'Something went wrong on our side'
  let details
  if (err instanceof HttpError) {
    ({ status, code, message, details } = err)
  } else if (BODY_ERRORS[err?.type]) {
    [status, code, message] = BODY_ERRORS[err.type]
  } else if (isUnavailable(err)) {
    status = 503
    code = 'service_unavailable'
    message = 'A backing service is unavailable. Retry shortly.'
  }
  if (status === 503) res.set('Retry-After', '1') // every 503 here is temporary
  if (status >= 500) {
    log.error('request failed', { requestId: req.id, method: req.method, path: req.path, ...errorFields(err) })
  }
  res.status(status).json({ error: { code, message, ...(details && { details }) } })
}
