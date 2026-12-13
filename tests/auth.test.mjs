import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { identityConfig } from '../src/config/identity.ts';
import { authentication, authorize } from '../src/middleware/identity.ts';
import { createApp } from '../src/app.ts';
import { listen } from './http.mjs';

const env = {
  AUTH_ISSUER: 'https://issuer.test', AUTH_AUDIENCE: 'test-api',
  AUTH_JWKS_URL: 'https://issuer.test/jwks', AUTH_ALGORITHMS: 'ES256',
  AUTH_ROLES_CLAIM: 'realm.roles', AUTH_SCOPES_CLAIM: 'permissions',
  AUTH_LEARNER_ROLES: 'student', AUTH_CURATOR_ROLES: 'editor,admin',
  AUTH_SERVICE_ROLES: 'producer', AUTH_SERVICE_SCOPES: 'internal',
};
const config = identityConfig(env);
let first, second;
async function key(kid) {
  const pair = await generateKeyPair('ES256');
  return { privateKey: pair.privateKey, jwk: { ...await exportJWK(pair.publicKey), kid, alg: 'ES256' } };
}
before(async () => { [first, second] = await Promise.all([key('first'), key('second')]); });

function token(overrides = {}, signer = first) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: config.issuer, aud: config.audience, iat: now, exp: now + 600,
    sub: 'fixture-subject', realm: { roles: ['student'] }, permissions: 'read', ...overrides })
    .setProtectedHeader({ alg: 'ES256', kid: signer.jwk.kid }).sign(signer.privateKey);
}

async function fixture(t) {
  const app = createApp({ frontendOrigin: 'https://client.test', nodeEnv: 'test',
    identity: config, redis: { consume: async () => ({ count: 1, retryAfter: 60 }), verify: async () => {} },
    requestsPerMinute: 20, mongoProbe: async () => {} });
  const { base } = await listen(t, app);
  const request = globalThis.fetch;
  let keys = [first.jwk];
  const jwks = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, config.jwksUrl.href);
    return Response.json({ keys });
  });
  return { jwks, rotate: next => { keys = next; },
    me: async jwt => request(base + '/api/auth/me', { headers: jwt ? { Authorization: 'Bearer ' + jwt } : {} }) };
}

test('valid signed identity uses the stable subject and configured role', async t => {
  const { me } = await fixture(t);
  const res = await me(await token());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { subject: 'fixture-subject', access: ['learner'] });
});

for (const [description, claims] of Object.entries({
  'wrong issuer': { iss: 'https://other.test' }, 'wrong audience': { aud: 'other' },
  expired: { iat: 1000, exp: 1001 }, 'missing sub': { sub: undefined }, 'blank sub': { sub: '  ' },
  'missing expiry': { exp: undefined }, 'missing issued-at': { iat: undefined },
  'lifetime above 24h': { exp: Math.floor(Date.now() / 1000) + 90000 },
  'future issued-at': { iat: Math.floor(Date.now() / 1000) + 60 },
})) {
  test('rejects ' + description, async t => {
    const { me } = await fixture(t);
    assert.equal((await me(await token(claims))).status, 401);
  });
}

test('rejects missing, malformed, wrongly signed and disallowed-algorithm tokens', async t => {
  const { me } = await fixture(t);
  const wrongKey = await token({}, { ...second, jwk: first.jwk });
  const wrongAlg = await new SignJWT({ sub: 'fixture' }).setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
  for (const jwt of [undefined, 'malformed', wrongKey, wrongAlg]) assert.equal((await me(jwt)).status, 401);
});

test('refreshes rotated keys after the cooldown and rejects a retired key', async t => {
  const { me, rotate, jwks } = await fixture(t);
  const oldToken = await token();
  const newToken = await token({}, second);
  assert.equal((await me(oldToken)).status, 200);
  rotate([second.jwk]);
  assert.equal((await me(newToken)).status, 401);
  const later = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await me(newToken)).status, 200);
  assert.equal((await me(oldToken)).status, 401);
  assert.equal(jwks.mock.callCount(), 2);
});

test('unavailable identity provider fails closed with a generic 503', async t => {
  const { me, jwks } = await fixture(t);
  jwks.mock.mockImplementation(() => Promise.reject(new Error('private provider details')));
  const res = await me(await token());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'Identity unavailable' });
});

test('enforces role mappings and all required scopes', async t => {
  const { me } = await fixture(t);
  for (const [roles, scope, status, access] of [
    [['other'], 'internal', 403], [['producer'], 'read', 403],
    [['admin'], '', 200, 'curator'], [['producer'], 'read internal', 200, 'service'],
  ]) {
    const res = await me(await token({ realm: { roles }, permissions: scope }));
    assert.equal(res.status, status);
    if (access) assert.deepEqual((await res.json()).access, [access]);
  }
});

test('route-specific authorization ignores identity and scopes in the request body', async t => {
  const app = express();
  app.use(express.json(), authentication(config), authorize(['service'], ['post-award']));
  app.post('/', (_req, res) => res.json({ subject: res.locals.principal.subject }));
  const { base } = await listen(t, app);
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [first.jwk] }));
  for (const [role, scopes, status] of [
    ['student', 'internal post-award', 403], ['producer', 'internal', 403], ['producer', 'internal post-award', 200],
  ]) {
    const jwt = await token({ realm: { roles: [role] }, permissions: scopes });
    const res = await request(base, { method: 'POST', headers: { Authorization: 'Bearer ' + jwt,
      'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'other', scopes: ['post-award'] }) });
    assert.equal(res.status, status);
    if (status === 200) assert.deepEqual(await res.json(), { subject: 'fixture-subject' });
  }
});

test('absent, partial or unsafe identity configuration provides no bypass', () => {
  assert.equal(identityConfig({}), undefined);
  for (const settings of [{ NODE_ENV: 'production' }, { AUTH_ISSUER: 'incomplete' },
    { ...env, AUTH_ALGORITHMS: 'HS256' }, { ...env, AUTH_JWKS_URL: 'http://issuer.test' },
    { ...env, AUTH_SERVICE_SCOPES: '' }]) assert.throws(() => identityConfig(settings));
});
