export type Access = 'learner' | 'curator' | 'service';

export interface IdentityConfig {
  issuer: string;
  audience: string;
  jwksUrl: URL;
  algorithms: string[];
  rolesClaim: string;
  scopesClaim: string;
  policies: Record<Access, { roles: string[]; scopes: string[] }>;
}

const asymmetric = new Set(['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512',
  'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519']);

function list(value?: string): string[] {
  return (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
}

export function identityConfig(env: NodeJS.ProcessEnv): IdentityConfig | undefined {
  const issuer = env.AUTH_ISSUER?.trim();
  if (!Object.entries(env).some(([key, value]) => key.startsWith('AUTH_') && value?.trim())) {
    if (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') {
      throw new Error('Configure central identity before staging or production startup.');
    }
    return undefined;
  }
  const audience = env.AUTH_AUDIENCE?.trim();
  const jwksUrl = URL.parse(env.AUTH_JWKS_URL ?? '');
  const algorithms = list(env.AUTH_ALGORITHMS);
  if (!issuer || !audience || jwksUrl?.protocol !== 'https:' || jwksUrl.username || jwksUrl.password
      || jwksUrl.hash || !algorithms.length || algorithms.some(alg => !asymmetric.has(alg))) {
    throw new Error('Configure the identity issuer, audience, HTTPS JWKS URL and asymmetric algorithm allowlist.');
  }
  const rolesClaim = env.AUTH_ROLES_CLAIM?.trim();
  const scopesClaim = env.AUTH_SCOPES_CLAIM?.trim();
  if (!rolesClaim || !scopesClaim) throw new Error('Configure the identity role and scope claim names.');
  const policies = {
    learner: { roles: list(env.AUTH_LEARNER_ROLES), scopes: list(env.AUTH_LEARNER_SCOPES) },
    curator: { roles: list(env.AUTH_CURATOR_ROLES), scopes: list(env.AUTH_CURATOR_SCOPES) },
    service: { roles: list(env.AUTH_SERVICE_ROLES), scopes: list(env.AUTH_SERVICE_SCOPES) },
  };
  if (policies.service.roles.length && !policies.service.scopes.length) {
    throw new Error('Trusted service access requires explicit scopes.');
  }
  if (!Object.values(policies).some(policy => policy.roles.length)) {
    throw new Error('Configure at least one central role mapping.');
  }
  return { issuer, audience, jwksUrl, algorithms, rolesClaim, scopesClaim, policies };
}
