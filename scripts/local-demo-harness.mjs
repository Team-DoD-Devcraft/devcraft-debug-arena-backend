/**
 * Local-only isolated demonstration harness for manual browser testing of the
 * DevCraft Debug Arena & Leaderboard frontend + backend.
 *
 * SAFETY GUARANTEES:
 * - Refuses to run in staging or production.
 * - Never reads .env or connects to MONGO_URI / shared MongoDB Atlas.
 * - Uses disposable local MongoMemoryReplSet and ephemeral ES256 JWKS.
 * - Only runs deterministic seeded challenges in an isolated local process.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { io } from 'socket.io-client';
import { createApp } from '../src/app.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { identityConfig } from '../src/config/identity.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { createMongoRateLimiter } from '../src/middleware/rate-limit.ts';
import { XPService } from '../src/progression/service.ts';
import { RealtimeGateway } from '../src/realtime/gateway.ts';

if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
  throw new Error('local-demo-harness.mjs is strictly for local development and cannot run in staging or production.');
}

const smoke = process.argv.includes('--smoke');
const port = smoke ? 0 : Number(process.env.DEMO_PORT || '5003');
const frontendOrigin = process.env.FRONTEND_URL || 'http://localhost:5173';

const key = await generateKeyPair('ES256');
const jwk = await exportJWK(key.publicKey);
jwk.kid = 'demo-k1';
jwk.alg = 'ES256';
jwk.use = 'sig';

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url === 'https://keys.invalid/demo') {
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return realFetch(input, init);
};

const identity = identityConfig({
  NODE_ENV: 'test',
  AUTH_ISSUER: 'demo-issuer',
  AUTH_AUDIENCE: 'demo-api',
  AUTH_JWKS_URL: 'https://keys.invalid/demo',
  AUTH_ALGORITHMS: 'ES256',
  AUTH_ROLES_CLAIM: 'roles',
  AUTH_SCOPES_CLAIM: 'scope',
  AUTH_LEARNER_ROLES: 'learner',
  AUTH_CURATOR_ROLES: 'curator',
  AUTH_SERVICE_ROLES: 'producer',
  AUTH_SERVICE_SCOPES: 'internal',
});

async function makeToken(sub = 'demo-learner-1', role = 'learner') {
  return new SignJWT({ roles: [role], scope: 'read' })
    .setProtectedHeader({ alg: 'ES256', kid: 'demo-k1' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('8h')
    .setIssuer(identity.issuer)
    .setAudience(identity.audience)
    .sign(key.privateKey);
}

const replica = await MongoMemoryReplSet.create({
  binary: {
    version: '7.0.24',
    downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
  },
  replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
});

const db = await mongoose.createConnection(replica.getUri('demo_arena_local')).asPromise();

const catalog = new ChallengeCatalog(db, async expected => ({
  ...expected,
  evidenceId: 'demo-cert',
  starterFailedIntendedTest: true,
  referencePassedAll: true,
}));
const xpService = new XPService(db);
const leaderboardService = new LeaderboardService(db);
const rateLimiter = createMongoRateLimiter(db);

let gateway;
const proxy = {
  publishSessionEvent(sessionId, eventName, version, payload) {
    gateway?.publishSessionEvent(sessionId, eventName, version, payload);
  },
};

const debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator({ timeoutMs: 3000 }), xpService, {
  realtime: proxy,
});

await Promise.all([
  catalog.initialize(),
  xpService.initialize(),
  debuggingService.initialize(),
  leaderboardService.initialize(),
  rateLimiter.initialize?.(),
]);

const curator = 'demo-curator';
const shaA = 'sha256:' + 'a'.repeat(64);
const shaB = 'sha256:' + 'b'.repeat(64);

async function seedChallenge({ slug, order, title, tech, diff, xp, filePath, starterCode, testScript, bugLine, hint }) {
  const timeLimitSeconds = diff === 'Beginner' ? 300 : diff === 'Intermediate' ? 180 : 120;
  const draft = await catalog.create({
    slug,
    displayOrder: order,
    content: {
      title,
      technology: tech,
      difficulty: diff,
      description: `Debug and fix ${title}.`,
      prompt: `Repair ${filePath} so all hidden assertions pass.`,
      expectedBehavior: ['All assertions pass'],
      starterFiles: [{ path: filePath, content: starterCode }],
      editablePaths: [filePath],
      terminalLogs: ['AssertionError: Unexpected return value'],
      browserLogs: [],
      baseXP: xp,
      timeLimitSeconds,
      runtimeDigest: shaA,
      guidance: {
        shortProblem: `${title} returns the wrong value.`,
        bugLine,
        practise: [tech, diff],
        hint,
        checkMessage: 'All assertions passed.',
        insight: 'Inspect the return expression carefully.',
        tip: 'Verify edge cases before submitting.',
      },
    },
  }, curator);
  await catalog.replaceTests(draft.id, {
    draftVersion: 1,
    cases: [{ testId: `${slug}-t1`, description: 'Primary assertion', testScript }],
    referenceFixDigest: shaB,
  }, curator);
  await catalog.publish(draft.id, { draftVersion: 2, catalogVersion: 0 }, curator);
}

await seedChallenge({
  slug: 'react-counter-fix',
  order: 0,
  title: 'Counter Increment Bug',
  tech: 'React',
  diff: 'Beginner',
  xp: 150,
  filePath: 'Counter.jsx',
  starterCode: 'export const next = n => n + 1;\n',
  testScript: 'test("adds two", () => expect(observe(0)).toBe(2));',
  bugLine: 'export const next = n => n + 1;',
  hint: 'Change n + 1 to n + 2.',
});

await seedChallenge({
  slug: 'js-sum-bug',
  order: 1,
  title: 'Offset Operator Bug',
  tech: 'JavaScript',
  diff: 'Intermediate',
  xp: 250,
  filePath: 'sum.js',
  starterCode: 'export const next = n => n - 2;\n',
  testScript: 'test("adds five", () => expect(observe(10)).toBe(15));',
  bugLine: 'export const next = n => n - 2;',
  hint: 'Change n - 2 to n + 5.',
});

await seedChallenge({
  slug: 'double-value-fix',
  order: 2,
  title: 'Double Value Utility',
  tech: 'JavaScript',
  diff: 'Beginner',
  xp: 100,
  filePath: 'double.js',
  starterCode: 'export const next = n => n;\n',
  testScript: 'test("doubles input", () => expect(observe(4)).toBe(8));',
  bugLine: 'export const next = n => n;',
  hint: 'Return n * 2.',
});

await xpService.syncRoster('demo-peer-1', { displayName: 'Nadia Patel', eligible: true });
await xpService.syncRoster('demo-learner-1', { displayName: 'Demo Learner', eligible: true });
await xpService.recordExternalAward({
  userId: 'demo-peer-1',
  producer: 'workspace',
  sourceEventId: 'demo-peer-seed-1',
  sourceType: 'workspace',
  amount: 240,
  awardedAt: new Date().toISOString(),
}, 'demo-producer', 'workspace');
await leaderboardService.publishDailySnapshots(new Date(), { force: true });

const app = createApp({
  identity,
  frontendOrigin,
  nodeEnv: 'development',
  allowUnscheduledLeaderboardRebuild: true,
  onLeaderboardPublished: ({ publicationId, publishedAt, nextUpdateAt }) => {
    gateway?.publishLeaderboardUpdated({ publicationId, publishedAt, nextUpdateAt });
  },
  requestsPerMinute: 1000,
  db,
  rateLimiter,
  mongoProbe: async () => db.db.command({ ping: 1 }),
  realtime: proxy,
}, { catalog, xpService, leaderboardService, debuggingService });

const server = createServer(app);
gateway = new RealtimeGateway(server, db, frontendOrigin, identity);
server.listen(port, '127.0.0.1');
await once(server, 'listening');

async function shutdown() {
  await gateway.close();
  try { await db.close(); } finally { await replica.stop(); }
}

const origin = 'http://127.0.0.1:' + server.address().port;
const learnerToken = await makeToken('demo-learner-1', 'learner');
const curatorToken = await makeToken('demo-curator', 'curator');

if (smoke) {
  const socket = io(origin, {
    auth: { token: learnerToken },
    autoConnect: false,
    reconnection: false,
    timeout: 5000,
  });
  const signal = AbortSignal.timeout(10_000);
  const request = (path, token, method = 'GET') => fetch(origin + path, {
    method, signal, headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  try {
    const ready = await request('/api/health/ready');
    assert.equal(ready.status, 200);
    const global = '/api/v1/leaderboards/global';
    const rebuild = '/api/v1/internal/leaderboards/rebuild';
    const before = await request(global, learnerToken).then(response => response.json());
    assert.equal(before.you.xp, 0);
    assert.equal(before.entries[0].xp, 240);
    assert.equal(before.scheduleTimezone, 'Asia/Colombo');
    assert.equal((await request(rebuild, learnerToken, 'POST')).status, 403);
    const connected = once(socket, 'connect', { signal });
    socket.connect();
    await connected;
    const update = once(socket, 'leaderboard.updated', { signal });
    const [response, [event]] = await Promise.all([request(rebuild, curatorToken, 'POST'), update]);
    assert.equal(response.status, 200);
    const publication = await response.json();
    assert.equal(event.publicationId, publication.publicationId);
    assert.equal((await request(global, learnerToken).then(result => result.json())).lastUpdatedAt, event.publishedAt);
    console.log('Local demo smoke passed: isolated MongoDB readiness, seeded rankings, curator authorization, and Socket.IO publication.');
  } finally {
    socket.disconnect();
    await shutdown();
  }
} else {
  console.log('');
  console.log('=== DevCraft Debug Arena: Local Demo Harness Ready ===');
  console.log('Backend API + Socket.IO : ' + origin);
  console.log('Allowed Frontend Origin : ' + frontendOrigin);
  console.log('Storage                 : Disposable local MongoDB replica set');
  console.log('');
  console.log('Paste this once in Browser DevTools Console on http://localhost:5173 to sign in:');
  console.log("sessionStorage.setItem('devcraft_access_token', '" + learnerToken + "'); window.dispatchEvent(new CustomEvent('devcraft_auth_token_changed'));");
  console.log('');
  console.log('Simulate a daily leaderboard publication with the curator token:');
  console.log('curl -X POST ' + origin + '/api/v1/internal/leaderboards/rebuild -H "Authorization: Bearer ' + curatorToken + '"');
  console.log('');
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
