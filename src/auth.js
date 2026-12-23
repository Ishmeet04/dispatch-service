// Identity ("who are you?") and authorization ("may you do this?") are separate steps:
//   authenticate      -> verifies the JWT and sets req.actor = { id, role }
//   requireRole       -> checks the role
//   requireSelfRider  -> checks the rider acts on their own /riders/:id
// Ownership of a specific order is checked against the stored row (see orders.js).
import jwt from 'jsonwebtoken'
import { HttpError, forbidden } from './errors.js'

export const ROLES = Object.freeze(['customer', 'restaurant', 'rider', 'admin'])
const ISSUER = 'tomato-live'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The SERVER picks the algorithm. Verifying with algorithms: ['HS256'] rejects
// "alg": "none" and algorithm-confusion tokens, whatever the token header claims.
export function issue(id, role, key, expiresIn = '24h') {
  return jwt.sign({ role }, key, { subject: id, issuer: ISSUER, algorithm: 'HS256', expiresIn })
}

export function verify(token, key) {
  return jwt.verify(token, key, { issuer: ISSUER, algorithms: ['HS256'] })
}

export function authenticate(key) {
  return function authenticateRequest(req, res, next) {
    const match = /^Bearer +(\S+)$/i.exec(req.get('authorization') ?? '')
    if (!match) return next(new HttpError(401, 'unauthorized', 'Missing bearer token'))
    let claims
    try {
      claims = verify(match[1], key)
    } catch (err) {
      const expired = err.name === 'TokenExpiredError'
      return next(new HttpError(401, expired ? 'token_expired' : 'invalid_token',
        expired ? 'Token has expired' : 'Token is invalid'))
    }
    if (typeof claims.sub !== 'string' || !UUID.test(claims.sub) ||
        typeof claims.exp !== 'number' || typeof claims.iat !== 'number' ||
        !ROLES.includes(claims.role)) {
      return next(new HttpError(401, 'invalid_token', 'Token claims are incomplete'))
    }
    req.actor = { id: claims.sub.toLowerCase(), role: claims.role }
    next()
  }
}

export function requireRole(...roles) {
  return function checkRole(req, res, next) {
    if (roles.includes(req.actor.role)) return next()
    next(forbidden(`Only ${roles.join(' or ')} accounts can do this`))
  }
}

// /api/riders/:id/... : the token's subject must BE that rider.
export function requireSelfRider(req, res, next) {
  if (req.actor.role === 'rider' && req.actor.id === req.params.id?.toLowerCase()) return next()
  next(forbidden('Riders can only act on their own account'))
}
