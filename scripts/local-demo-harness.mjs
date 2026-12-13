/**
 * Local-only isolated demonstration harness for manual browser testing of the
 * DevCraft Debug Arena & Leaderboard frontend + backend.
 *
 * SAFETY GUARANTEES:
 * - Refuses to run when NODE_ENV === 'production'.
 * - Never reads .env or connects to MONGO_URI / shared MongoDB Atlas.
 * - Uses disposable local MongoMemoryReplSet + ioredis-mock + ephemeral ES256 JWKS.
 * - Only runs deterministic seeded challenges in an isolated local process.
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import RedisMock from 'ioredis-mock';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { identityConfig } from '../src/config/identity.ts';
import { createRedisStore } from '../src/config/redis.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { RealtimeGateway } from '../src/realtime/gateway.ts';

if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
  throw new Error('local-demo-harness.mjs is strictly for local development and cannot run in staging or production.');
}

class DemoRedis extends RedisMock {
  get status() {
    return this.connected ? 'ready' : 'end';
  }
}

const port = Number(process.env.DEMO_PORT || '5003');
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
const redis = createRedisStore('redis://127.0.0.1:6399', DemoRedis);
await redis.connect();

const catalog = new ChallengeCatalog(db, async expected => ({
  ...expected,
  evidenceId: 'demo-cert',
  starterFailedIntendedTest: true,
  referencePassedAll: true,
}));
const xpService = new XPService(db);
const leaderboardService = new LeaderboardService(db, redis);

let gateway;
const proxy = {
  publishSessionEvent(sessionId, eventName, version, payload) {
    gateway?.publishSessionEvent(sessionId, eventName, version, payload);
  },
};

const debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator({ timeoutMs: 3000 }), xpService, {
  onWinSettled: async () => {
    await leaderboardService.flushOutbox();
  },
  realtime: proxy,
});

await Promise.all([
  catalog.initialize(),
  xpService.initialize(),
  debuggingService.initialize(),
  leaderboardService.initialize(),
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
await leaderboardService.flushOutbox();
await leaderboardService.rebuild();

const app = createApp({
  redis,
  identity,
  frontendOrigin,
  requestsPerMinute: 1000,
  db,
  mongoProbe: async () => db.db.command({ ping: 1 }),
  realtime: proxy,
}, { catalog, xpService, leaderboardService, debuggingService });

const server = createServer(app);
gateway = new RealtimeGateway(server, db, frontendOrigin, identity);
server.listen(port);
await once(server, 'listening');

const learnerToken = await makeToken('demo-learner-1', 'learner');
console.log('');
console.log('=== DevCraft Debug Arena: Local Demo Harness Ready ===');
console.log(`Backend API + Socket.IO : http://localhost:${port}`);
console.log(`Allowed Frontend Origin : ${frontendOrigin}`);
console.log('Storage                 : Isolated MongoMemoryReplSet + ioredis-mock (Atlas untouched)');
console.log('');
console.log('Paste this once in Browser DevTools Console on http://localhost:5173 to sign in:');
console.log(`sessionStorage.setItem('devcraft_access_token', '${learnerToken}'); window.dispatchEvent(new CustomEvent('devcraft_auth_token_changed'));`);
console.log('');

const shutdown = async () => {
  server.close();
  await redis.quit().catch(() => {});
  await db.close().catch(() => {});
  await replica.stop().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
