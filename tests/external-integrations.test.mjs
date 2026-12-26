import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { binding } from '../src/challenges/certification.ts';
import { identityConfig } from '../src/config/identity.ts';
import { createHttpCertificationProvider } from '../src/evaluator/certification-provider.ts';
import { CentralRosterAdapter } from '../src/integrations/central-roster.ts';
import { MentorshipRewardAdapter } from '../src/integrations/mentorship-rewards.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { content, hidden } from './challenge-fixtures.mjs';

let replica, db, xpService, leaderboardService, catalog, server, origin, key;
const httpFetch = globalThis.fetch;
const config = identityConfig({
  AUTH_ISSUER: 'ext-issuer',
  AUTH_AUDIENCE: 'ext-api',
  AUTH_JWKS_URL: 'https://keys.invalid/ext',
  AUTH_ALGORITHMS: 'ES256',
  AUTH_ROLES_CLAIM: 'roles',
  AUTH_SCOPES_CLAIM: 'scope',
  AUTH_LEARNER_ROLES: 'learner',
  AUTH_CURATOR_ROLES: 'curator',
  AUTH_SERVICE_ROLES: 'producer',
  AUTH_SERVICE_SCOPES: 'internal',
});

async function makeToken(subject, role, scope = 'internal') {
  return new SignJWT({ roles: [role], scope })
    .setProtectedHeader({ alg: 'ES256', kid: 'ext-k1' })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('10m')
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .sign(key.privateKey);
}

async function api(method, path, subject, role, scope, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (subject) headers.Authorization = 'Bearer ' + await makeToken(subject, role, scope);
  const res = await httpFetch(origin + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  replica = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.24',
      downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
    },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
  });
  db = await mongoose.createConnection(replica.getUri('ext_integrations_test')).asPromise();

  catalog = new ChallengeCatalog(db);
  xpService = new XPService(db);
  leaderboardService = new LeaderboardService(db);
  await Promise.all([catalog.initialize(), xpService.initialize(), leaderboardService.initialize()]);

  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'ext-k1', alg: 'ES256' };
  globalThis.fetch = async (url, init) => {
    if (String(url) === config.jwksUrl.href) {
      return Response.json({ keys: [jwk] });
    }
    return httpFetch(url, init);
  };

  const app = createApp(
    {
      frontendOrigin: 'https://client.test',
      nodeEnv: 'test',
      identity: config,
      rateLimiter: { consume: async () => ({ count: 1, retryAfter: 60 }) },
      requestsPerMinute: 500,
      mongoProbe: async () => {},
      db,
    },
    { catalog, xpService, leaderboardService },
  );
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  globalThis.fetch = httpFetch;
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  try { await db?.close(); } finally { await replica?.stop(); }
});

test('Central USER roster batch and pull adapters sync eligible learners to Mongo', async () => {
  const batch = await api('POST', '/api/v1/internal/roster/batch', 'svc-roster', 'producer', 'internal roster:write', {
    users: [
      { userId: 'roster-u1', username: 'amaya', displayName: 'Amaya Fernando', eligible: true },
      { userId: 'roster-u2', username: 'kavindu', displayName: 'Kavindu Silva', eligible: true },
    ],
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.body.synced, 2);

  const adapter = new CentralRosterAdapter(xpService);
  const pulled = await adapter.pullAndSync(
    new URL('https://central-users.test/roster'),
    'svc-jwt',
    async (url, init) => {
      assert.equal(String(url), 'https://central-users.test/roster');
      assert.equal(init.headers.Authorization, 'Bearer svc-jwt');
      return Response.json({
        users: [{ userId: 'roster-u3', displayName: 'Nethmi Perera', eligible: true }],
      });
    },
  );
  assert.equal(pulled.synced, 1);
  await assert.rejects(
    adapter.pullAndSync(new URL('https://central-users.test/roster'), undefined, async () => new Response('down', { status: 503 })),
    { status: 503 },
  );
});

test('External certification HTTP provider validates evidence strictly and handles 404/503', async () => {
  const expected = binding('rev-123', 1, content(), hidden);
  const endpoint = new URL('https://certifier.test/verify');

  const validProvider = createHttpCertificationProvider(endpoint, 'cert-secret', async (_url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer cert-secret');
    return Response.json({
      ...expected,
      evidenceId: 'ev-http-1',
      starterFailedIntendedTest: true,
      referencePassedAll: true,
    });
  });
  const evidence = await validProvider(expected);
  assert.ok(evidence);
  assert.equal(evidence.evidenceId, 'ev-http-1');

  const invalidPayloadProvider = createHttpCertificationProvider(endpoint, undefined, async () =>
    Response.json({ ...expected, evidenceId: 'bad', starterFailedIntendedTest: false, referencePassedAll: true }),
  );
  assert.equal(await invalidPayloadProvider(expected), null);

  const notFoundProvider = createHttpCertificationProvider(endpoint, undefined, async () =>
    new Response(null, { status: 404 }),
  );
  assert.equal(await notFoundProvider(expected), null);

  const offlineProvider = createHttpCertificationProvider(endpoint, undefined, async () =>
    new Response(null, { status: 503 }),
  );
  await assert.rejects(offlineProvider(expected), /Certification lookup failed/);
});

test('Workspace and Dojo XP ingestion adapters enforce scopes, idempotency, and streak rules', async () => {
  const ws = await api('POST', '/api/v1/xp/workspace/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', {
    userId: 'roster-u1',
    sourceEventId: 'ws-step-100',
    amount: 50,
    awardedAt: '2026-11-30T10:00:00.000Z',
  });
  assert.equal(ws.status, 201);
  assert.equal(ws.body.event.amount, 50);

  // Dojo token cannot post to Workspace endpoint.
  const wrongScope = await api('POST', '/api/v1/xp/workspace/events', 'svc-dojo', 'producer', 'internal xp:write xp:dojo', {
    userId: 'roster-u1',
    sourceEventId: 'ws-step-101',
    amount: 50,
  });
  assert.equal(wrongScope.status, 403);

  const dojo = await api('POST', '/api/v1/xp/dojo/events', 'svc-dojo', 'producer', 'internal xp:write xp:dojo', {
    userId: 'roster-u2',
    sourceType: 'dojo_streak_bonus',
    sourceEventId: 'dojo-streak-7',
    streakDays: 7,
    awardedAt: '2026-11-30T12:00:00.000Z',
  });
  assert.equal(dojo.status, 201);
  assert.equal(dojo.body.event.amount, 50);
});

test('Mentorship weekly rewards endpoint and webhook adapter deliver finalized tier entitlements idempotently', async () => {
  // Mark test learners as having completed at least one challenge to qualify for leaderboard ranking.
  await xpService.models.LearnerProfile.updateMany(
    { userId: { $in: ['roster-u1', 'roster-u2'] } },
    { $set: { distinctSolvedCount: 1 } },
  );
  // Finalize closed week 2026-11-30 (froze 2026-12-08T00:00:00Z; current time is > freeze).
  const fin = await api('POST', '/api/v1/internal/leaderboards/weekly/2026-11-30/finalize', 'svc-lb', 'producer', 'internal leaderboard:write', {
    force: true,
  });
  assert.equal(fin.status, 200);
  assert.equal(fin.body.status, 'finalized');

  const rewards = await api('GET', '/api/v1/internal/mentorship/weekly-rewards/2026-11-30', 'svc-mentor', 'producer', 'internal rewards:read');
  assert.equal(rewards.status, 200);
  assert.equal(rewards.body.weekKey, '2026-11-30');
  assert.ok(rewards.body.entitlements.length >= 1);
  assert.ok(rewards.body.entitlements.every(e => e.suggestedDiscountPercent === 20 || e.suggestedDiscountPercent === 10));

  const adapter = new MentorshipRewardAdapter(leaderboardService);
  const idempotencyKeys = new Set();
  const created = [];
  const deliveries = [];
  const consumer = async (_url, init) => {
    const key = init.headers['Idempotency-Key'];
    deliveries.push(key);
    assert.equal(init.headers.Authorization, 'Bearer mentor-token');
    if (!idempotencyKeys.has(key)) {
      idempotencyKeys.add(key);
      created.push(...JSON.parse(init.body).entitlements);
    }
    return Response.json({ ok: true });
  };
  const endpoint = new URL('https://mentorship.test/webhooks/weekly-rewards');
  const first = await adapter.publishToMentorship(endpoint, '2026-11-30', 'mentor-token', consumer);
  await leaderboardService.publishDailySnapshots(new Date(), { force: true });
  const retry = await adapter.publishToMentorship(endpoint, '2026-11-30', 'mentor-token', consumer);
  assert.ok(first.delivered && retry.delivered);
  assert.equal(first.snapshotId, retry.snapshotId);
  const idempotencyKey = ['2026-11-30:v', fin.body.version].join('');
  assert.deepEqual(deliveries, [idempotencyKey, idempotencyKey]);
  assert.equal(created.length, rewards.body.entitlements.length);
});
