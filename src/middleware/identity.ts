import type { RequestHandler } from 'express';
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from 'jose';
import type { Access, IdentityConfig } from '../config/identity.js';

export interface Principal {
  subject: string;
  username?: string;
  access: Access[];
  scopes: string[];
}

declare global {
  namespace Express {
    interface Locals { principal?: Principal }
  }
}

function claimValues(payload: JWTPayload, path: string): string[] {
  let value: unknown = payload;
  // Prefer a literal claim name (including URI namespaces), then try a dotted path.
  for (const key of Object.hasOwn(payload, path) ? [path] : path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return [];
    value = (value as Record<string, unknown>)[key];
  }
  if (typeof value === 'string') return value.split(/\s+/).filter(Boolean);
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : [];
}

export class IdentityUnavailableError extends Error {
  constructor() {
    super('Identity unavailable');
  }
}

export class InvalidIdentityTokenError extends Error {
  constructor() {
    super('Invalid bearer token');
  }
}

export interface VerifiedToken {
  principal: Principal;
  exp: number;
}

export function createTokenVerifier(config?: IdentityConfig) {
  const keys = config && createRemoteJWKSet(config.jwksUrl, {
    timeoutDuration: 3000, cooldownDuration: 30_000, cacheMaxAge: 600_000,
  });

  return async (token: string | undefined): Promise<VerifiedToken> => {
    if (!config || !keys) {
      throw new IdentityUnavailableError();
    }
    try {
      if (!token) throw new errors.JWTInvalid();
      const { payload } = await jwtVerify(token, keys, {
        algorithms: config.algorithms, issuer: config.issuer, audience: config.audience,
        requiredClaims: ['sub', 'iat', 'exp'], maxTokenAge: '24h',
      });
      const { sub, iat, exp } = payload;
      if (typeof sub !== 'string' || !sub.trim() || typeof iat !== 'number' || typeof exp !== 'number'
          || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp <= iat || exp - iat > 86400) {
        throw new errors.JWTInvalid();
      }
      const roles = claimValues(payload, config.rolesClaim);
      const scopes = claimValues(payload, config.scopesClaim);
      const username =
        typeof payload.username === 'string' && payload.username.trim()
          ? payload.username.trim()
          : undefined;
      const access = (Object.keys(config.policies) as Access[]).filter(name => {
        const rule = config.policies[name];
        return rule.roles.some(role => roles.includes(role)) && rule.scopes.every(scope => scopes.includes(scope));
      });
      return { principal: { subject: sub, ...(username ? { username } : {}), access, scopes }, exp };
    } catch (error) {
      if (error instanceof errors.JWTInvalid || error instanceof errors.JWTClaimValidationFailed
          || error instanceof errors.JWTExpired || error instanceof errors.JWSInvalid
          || error instanceof errors.JWSSignatureVerificationFailed || error instanceof errors.JWKSNoMatchingKey
          || error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JOSENotSupported) {
        throw new InvalidIdentityTokenError();
      }
      throw new IdentityUnavailableError();
    }
  };
}

export function authentication(config?: IdentityConfig): RequestHandler {
  const verify = createTokenVerifier(config);
  return async (req, res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    try {
      const verified = await verify(token);
      res.locals.principal = verified.principal;
    } catch (error) {
      if (error instanceof InvalidIdentityTokenError) {
        res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: error.message });
      } else {
        res.status(503).json({ error: 'Identity unavailable' });
      }
      return;
    }
    next();
  };
}

export function authorize(allowed: Access[], requiredScopes: string[] = []): RequestHandler {
  return (_req, res, next) => {
    const principal = res.locals.principal;
    if (!principal) {
      res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Authentication required' });
    } else if (!allowed.some(name => principal.access.includes(name))
        || !requiredScopes.every(scope => principal.scopes.includes(scope))) {
      res.status(403).json({ error: 'Forbidden' });
    } else {
      next();
    }
  };
}
