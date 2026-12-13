import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { io as ioClient } from 'socket.io-client';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { identityConfig } from '../src/config/identity.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { RealtimeGateway } from '../src/realtime/gateway.ts';
import { RetentionService } from '../src/retention/service.ts';
import { content } from './challenge-fixtures.mjs';

let replica, db, catalog, xpService, leaderboardService, debuggingService, retentionService, gateway, server, origin, key;
const httpFetch = globalThis.fetch;
const curator = 'fixture-curator';
const config = identityConfig({
  AUTH_ISSUER: 'rt-issuer',
  AUTH_AUDIENCE: 'rt-api',
  AUTH_JWKS_URL: 'https://keys.invalid/rt',
  AUTH_ALGORITHMS: 'ES256',
  AUTH_ROLES_CLAIM: 'roles',
  AUTH_SCOPES_CLAIM: 'scope',
  AUTH_LEARNER_ROLES: 'learner',
  AUTH_CURATOR_ROLES: 'curator',
  AUTH_SERVICE_ROLES: 'producer',
  AUTH_SERVICE_SCOPES: 'internal',
});

async function makeToken(subject, role = 'learner', ttlSeconds = 300) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ roles: [role], scope: 'internal privacy:write', iat: now, exp: now + ttlSeconds })
    .setProtectedHeader({ alg: 'ES256', kid: 'rt-k1' })
    .setSubject(subject)
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .sign(key.privateKey);
}

before(async () => {
  replica = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.24',
      downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
    },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
  });
  db = await mongoose.createConnection(replica.getUri('rt_retention_test')).asPromise();

  catalog = new ChallengeCatalog(db, async expected => ({
    ...expected,
    evidenceId: 'rt-cert',
    starterFailedIntendedTest: true,
    referencePassedAll: true,
  }));
  xpService = new XPService(db);
  leaderboardService = new LeaderboardService(db);
  retentionService = new RetentionService(db);

  let proxyTarget;
  const proxy = {
    publishSessionEvent(sessionId, eventName, version, payload) {
      proxyTarget?.publishSessionEvent(sessionId, eventName, version, payload);
    },
  };

  debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator({ timeoutMs: 3000 }), xpService, {
    realtime: proxy,
  });

  await Promise.all([
    catalog.initialize(),
    xpService.initialize(),
    debuggingService.initialize(),
    leaderboardService.initialize(),
  ]);

  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'rt-k1', alg: 'ES256' };
  globalThis.fetch = async () => Response.json({ keys: [jwk] });

  const app = createApp(
    {
      frontendOrigin: 'https://client.test',
      nodeEnv: 'test',
      identity: config,
      rateLimiter: { consume: async () => ({ count: 1, retryAfter: 60 }) },
      requestsPerMinute: 500,
      mongoProbe: async () => {},
      db,
      realtime: proxy,
    },
    { catalog, xpService, leaderboardService, debuggingService, retentionService },
  );
  server = createServer(app);
  gateway = new RealtimeGateway(server, db, 'https://client.test', config);
  proxyTarget = gateway;

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  globalThis.fetch = httpFetch;
  await gateway?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  try { await db?.close(); } finally { await replica?.stop(); }
});

test('D13/D07: Socket.IO enforces JWT auth, denies foreign rooms, delivers committed events, and disconnects at token expiry', async t => {
  const c = content({
    starterFiles: [{ path: 'src/counter.js', content: 'export const next = n => n + 1;' }],
    editablePaths: ['src/counter.js'],
  });
  const suite = {
    cases: [{ testId: 'adds-two', description: 'Adds two', testScript: 'test("adds two", () => expect(observe(1)).toBe(3));' }],
    referenceFixDigest: 'sha256:' + 'b'.repeat(64),
  };
  const draft = await catalog.create({ slug: 'socket-bug', displayOrder: 0, content: c }, curator);
  await catalog.replaceTests(draft.id, { draftVersion: 1, ...suite }, curator);
  await catalog.publish(draft.id, { draftVersion: 2, catalogVersion: 0 }, curator);

  // Invalid token rejected on handshake.
  const badSocket = ioClient(origin, { auth: { token: 'invalid' }, reconnection: false });
  const badErr = await once(badSocket, 'connect_error');
  assert.ok(badErr[0].message);
  badSocket.close();

  const ownerToken = await makeToken('rt-owner');
  const foreignToken = await makeToken('rt-foreign');
  const ownerSocket = ioClient(origin, { auth: { token: ownerToken }, reconnection: false });
  const foreignSocket = ioClient(origin, { auth: { token: foreignToken }, reconnection: false });
  t.after(() => { ownerSocket.close(); foreignSocket.close(); });

  await Promise.all([once(ownerSocket, 'connect'), once(foreignSocket, 'connect')]);

  const session = await debuggingService.startSession('rt-owner', { challengeSlug: 'socket-bug' });

  const foreignJoin = await new Promise(resolve => {
    foreignSocket.emit('session:join', { sessionId: session.id }, resolve);
  });
  assert.equal(foreignJoin.ok, false);
  assert.equal(foreignJoin.error, 'Forbidden');

  const ownerJoin = await new Promise(resolve => {
    ownerSocket.emit('session:join', { sessionId: session.id }, resolve);
  });
  assert.equal(ownerJoin.ok, true);

  const received = [];
  for (const name of ['attempt.evaluated', 'diagnostics.available', 'session.updated', 'xp.awarded']) {
    ownerSocket.on(name, payload => received.push({ name, payload }));
  }

  await debuggingService.submitAttempt('rt-owner', session.id, { code: 'export const next = n => n + 2;' });
  await new Promise(resolve => setTimeout(resolve, 100));

  const names = received.map(r => r.name);
  assert.ok(names.includes('attempt.evaluated'));
  assert.ok(names.includes('diagnostics.available'));
  assert.ok(names.includes('session.updated'));
  assert.ok(names.includes('xp.awarded'));
  for (const item of received) {
    assert.ok(item.payload.eventId);
    assert.equal(item.payload.sessionId, session.id);
    assert.ok(item.payload.version >= 2);
    assert.ok(item.payload.serverTime);
  }

  // Short-lived JWT disconnects automatically at expiry (D07).
  const shortSocket = ioClient(origin, { auth: { token: await makeToken('rt-short', 'learner', 1) }, reconnection: false });
  t.after(() => shortSocket.close());
  await once(shortSocket, 'connect');
  const [reason] = await once(shortSocket, 'disconnect');
  assert.ok(reason);
});

test('D12: retention expires 14d diagnostics, 30d raw code, compacts 730d XP events, and reapplies erasures', async () => {
  const oldDate = new Date('2024-01-01T00:00:00.000Z');
  await xpService.ensureLearner('ret-user', { displayName: 'Ret Learner' });

  const c = content({
    starterFiles: [{ path: 'src/counter.js', content: 'export const next = n => n + 1;' }],
    editablePaths: ['src/counter.js'],
  });
  const suite = {
    cases: [{ testId: 'adds-two', description: 'Adds two', testScript: 'test("adds two", () => expect(observe(1)).toBe(3));' }],
    referenceFixDigest: 'sha256:' + 'b'.repeat(64),
  };
  const draft = await catalog.create({ slug: 'retention-bug', displayOrder: 1, content: c }, curator);
  await catalog.replaceTests(draft.id, { draftVersion: 1, ...suite }, curator);
  await catalog.publish(draft.id, { draftVersion: 2, catalogVersion: 0 }, curator);

  const s = await debuggingService.startSession('ret-user', { challengeSlug: 'retention-bug' });
  await debuggingService.submitAttempt('ret-user', s.id, { code: 'export const next = n => n + 2;' });

  // Backdate attempt & XP event over 730 days ago.
  await debuggingService.models.DebugAttempt.updateMany({ userId: 'ret-user' }, { $set: { submittedAt: oldDate } });
  await xpService.models.XPEvent.updateMany({ userId: 'ret-user' }, { $set: { awardedAt: oldDate } });

  const beforeProfile = await xpService.models.LearnerProfile.findOne({ userId: 'ret-user' }).lean();
  const reports = await Promise.all([
    retentionService.runRetentionPass(new Date('2026-12-11T00:00:00.000Z')),
    retentionService.runRetentionPass(new Date('2026-12-11T00:00:00.000Z')),
  ]);
  const report = {
    purgedDiagnostics: reports.reduce((sum, run) => sum + run.purgedDiagnostics, 0),
    purgedRawSubmissions: reports.reduce((sum, run) => sum + run.purgedRawSubmissions, 0),
    compactedEvidenceEvents: reports.reduce((sum, run) => sum + run.compactedEvidenceEvents, 0),
  };
  assert.ok(report.purgedDiagnostics >= 1);
  assert.ok(report.purgedRawSubmissions >= 1);
  assert.ok(report.compactedEvidenceEvents >= 1);

  const attemptAfter = await debuggingService.models.DebugAttempt.findOne({ userId: 'ret-user' }).lean();
  assert.equal(attemptAfter.submittedFiles, null);
  assert.equal(attemptAfter.feedback, null);

  const afterProfile = await xpService.models.LearnerProfile.findOne({ userId: 'ret-user' }).lean();
  assert.equal(afterProfile.totalXP, beforeProfile.totalXP);
  assert.equal(afterProfile.openingBalanceXP, beforeProfile.totalXP);

  // Erasure + post-restore tombstone reapplication.
  await leaderboardService.rebuild();
  const compactedBoard = await leaderboardService.getLeaderboard('global', 'ret-user');
  assert.equal(compactedBoard.you.xp, beforeProfile.totalXP);
  const erased = await retentionService.eraseLearner('ret-user', 'gdpr');
  assert.equal(erased.erased, true);
  const anonymizedBoard = await leaderboardService.getLeaderboard('global', 'ret-user');
  assert.equal(anonymizedBoard.you, null);
  assert.equal(anonymizedBoard.lastUpdatedAt, compactedBoard.lastUpdatedAt);
  assert.ok(anonymizedBoard.entries.some(row => row.displayName === 'Erased learner'));
  await leaderboardService.publishDailySnapshots(new Date(), { force: true });

  const profileErased = await xpService.models.LearnerProfile.findOne({ userId: 'ret-user' }).lean();
  assert.equal(profileErased.eligible, false);
  assert.equal(profileErased.displayName, null);

  // Simulate backup restore reintroducing ret-user PII.
  await xpService.models.LearnerProfile.updateOne(
    { userId: 'ret-user' },
    { $set: { eligible: true, displayName: 'Restored Name', erasedAt: null } },
  );
  const reapplied = await retentionService.reapplyErasures();
  assert.equal(reapplied.reappliedCount, 1);
  const profileReErased = await xpService.models.LearnerProfile.findOne({ userId: 'ret-user' }).lean();
  assert.equal(profileReErased.eligible, false);
  assert.equal(profileReErased.displayName, null);
});
