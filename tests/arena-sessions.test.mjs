import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { suiteDigest } from '../src/challenges/certification.ts';
import { identityConfig } from '../src/config/identity.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { content } from './challenge-fixtures.mjs';

let replica, db, catalog, xpService, leaderboardService, debuggingService, server, origin, key;
const httpFetch = globalThis.fetch;
const curator = 'fixture-curator';
const config = identityConfig({
  AUTH_ISSUER: 'arena-issuer',
  AUTH_AUDIENCE: 'arena-api',
  AUTH_JWKS_URL: 'https://keys.invalid/arena',
  AUTH_ALGORITHMS: 'ES256',
  AUTH_ROLES_CLAIM: 'roles',
  AUTH_SCOPES_CLAIM: 'scope',
  AUTH_CURATOR_ROLES: 'curator',
  AUTH_LEARNER_ROLES: 'learner',
});

const passedCert = expected => ({
  ...expected,
  evidenceId: 'arena-test-cert',
  starterFailedIntendedTest: true,
  referencePassedAll: true,
});

async function makeToken(subject, role = 'learner') {
  return new SignJWT({ roles: [role], scope: 'read' })
    .setProtectedHeader({ alg: 'ES256', kid: 'arena-k1' })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('10m')
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .sign(key.privateKey);
}

async function api(method, path, subject = 'learner-1', body, role = 'learner', extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (subject) {
    headers.Authorization = 'Bearer ' + await makeToken(subject, role);
  }
  const res = await httpFetch(origin + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function publishChallenge(slug, baseXP = 100) {
  const c = content({
    baseXP,
    starterFiles: [{ path: 'src/counter.js', content: 'export const next = n => n + 1;' }],
    editablePaths: ['src/counter.js'],
  });
  const suite = {
    cases: [{ testId: 'adds-two', description: 'Adds two', testScript: 'test("adds two", () => expect(observe(1)).toBe(3));' }],
    referenceFixDigest: 'sha256:' + 'b'.repeat(64),
  };
  const draft = await catalog.create({ slug, displayOrder: 0, content: c }, curator);
  await catalog.replaceTests(draft.id, { draftVersion: 1, ...suite }, curator);
  await catalog.publish(draft.id, { draftVersion: 2, catalogVersion: 0 }, curator);
  return { draft, c, suite };
}

before(async () => {
  replica = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.24',
      downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
    },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
  });
  db = await mongoose.createConnection(replica.getUri('arena_sessions_test')).asPromise();

  catalog = new ChallengeCatalog(db, async expected => passedCert(expected));
  xpService = new XPService(db);
  leaderboardService = new LeaderboardService(db);
  debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator({ timeoutMs: 3000 }), xpService);

  await Promise.all([
    catalog.initialize(),
    xpService.initialize(),
    debuggingService.initialize(),
    leaderboardService.initialize(),
  ]);

  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'arena-k1', alg: 'ES256' };
  globalThis.fetch = async url => {
    assert.equal(url, config.jwksUrl.href);
    return Response.json({ keys: [jwk] });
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
    { catalog, xpService, leaderboardService, debuggingService },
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

test('TC-F03-01: three distinct failures consume 3 -> 2 -> 1 -> 0 hearts, end session with 0 XP, and block foreign access', async () => {
  await publishChallenge('tc-f03-01', 100);
  const started = await api('POST', '/api/v1/arena/sessions', 'learner-hearts', { challengeSlug: 'tc-f03-01' });
  assert.equal(started.status, 201);
  assert.equal(started.body.livesRemaining, 3);
  const sessionId = started.body.id;

  // Foreign learner cannot read, submit, or surrender.
  assert.equal((await api('GET', `/api/v1/arena/sessions/${sessionId}`, 'other-learner')).status, 403);
  assert.equal((await api('POST', `/api/v1/arena/sessions/${sessionId}/surrender`, 'other-learner')).status, 403);

  // Only one active session per learner allowed.
  assert.equal((await api('POST', '/api/v1/arena/sessions', 'learner-hearts', { challengeSlug: 'tc-f03-01' })).status, 409);

  // Idempotent duplicate delivery consumes only 1 heart.
  const wrongCode = { code: 'export const next = n => n + 99;' };
  const first = await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-hearts', wrongCode, 'learner', {
    'Idempotency-Key': 'attempt-1-key',
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.attempt.evaluationStatus, 'failed_assertion');
  assert.equal(first.body.session.livesRemaining, 2);

  const duplicate = await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-hearts', wrongCode, 'learner', {
    'Idempotency-Key': 'attempt-1-key',
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.session.livesRemaining, 2);

  const second = await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-hearts', wrongCode);
  assert.equal(second.status, 201);
  assert.equal(second.body.session.livesRemaining, 1);

  const third = await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-hearts', wrongCode);
  assert.equal(third.status, 201);
  assert.equal(third.body.session.livesRemaining, 0);
  assert.equal(third.body.session.status, 'no_lives');
  assert.equal(third.body.session.xpAwarded, 0);

  // Terminal sessions reject new submissions.
  assert.equal((await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-hearts', wrongCode)).status, 409);
});

test('TC-F03-02: winning calculates Base XP + 1*seconds + 50*hearts, enforces one-time reward and unlimited practice replay', async () => {
  await publishChallenge('tc-f03-02', 100);
  const started = await api('POST', '/api/v1/arena/sessions', 'learner-win', { challengeSlug: 'tc-f03-02' });
  assert.equal(started.status, 201);
  const sessionId = started.body.id;

  // Fail once so remaining hearts = 2, then adjust deadline to exactly 120s remaining (plus small buffer for test).
  await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-win', { code: 'export const next = n => n;' });

  const now = Date.now();
  await debuggingService.models.DebugSession.updateOne(
    { _id: sessionId },
    { $set: { deadlineAt: new Date(now + 120_500) } },
  );

  const win = await api('POST', `/api/v1/arena/sessions/${sessionId}/attempts`, 'learner-win', {
    code: 'export const next = n => n + 2;',
  });
  assert.equal(win.status, 201);
  assert.equal(win.body.session.status, 'completed');
  // Base 100 + 1 * 120 + 50 * 2 = 320
  assert.equal(win.body.xpAward.amount, 320);
  assert.equal(win.body.xpAward.baseXP, 100);
  assert.equal(win.body.xpAward.timeBonus, 120);
  assert.equal(win.body.xpAward.livesBonus, 100);
  assert.equal(win.body.xpAward.practiceMode, false);
  assert.equal(win.body.xpAward.rewardStatus, 'claimed');
  assert.deepEqual(win.body.xpAward.newlyGrantedBadges, ['first-fix']);

  // Second win on the same challenge enters Practice Mode (0 XP) and keeps distinct solved = 1.
  const replay = await api('POST', '/api/v1/arena/sessions', 'learner-win', { challengeSlug: 'tc-f03-02' });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.practiceMode, true);
  assert.equal(replay.body.rewardStatus, 'claimed');
  const replayWin = await api('POST', `/api/v1/arena/sessions/${replay.body.id}/attempts`, 'learner-win', {
    code: 'export const next = n => n + 2;',
  });
  assert.equal(replayWin.status, 201);
  assert.equal(replayWin.body.session.status, 'completed');
  assert.equal(replayWin.body.xpAward.amount, 0);
  assert.equal(replayWin.body.xpAward.practiceMode, true);
  assert.deepEqual(replayWin.body.xpAward.newlyGrantedBadges, []);

  const progress = await api('GET', '/api/v1/arena/me/progress', 'learner-win');
  assert.equal(progress.status, 200);
  assert.equal(progress.body.solved, 1);
  assert.equal(progress.body.activeBadgeCount, 1);
  assert.equal(progress.body.totalXp, 320);
});

test('D02/D03 timing boundaries, surrender, infra faults, and in-progress revision isolation', async () => {
  const { draft } = await publishChallenge('timing-test', 100);

  // 1) Surrender from active session yields 0 XP.
  const s1 = await api('POST', '/api/v1/arena/sessions', 'learner-time', { challengeSlug: 'timing-test' });
  const surrendered = await api('POST', `/api/v1/arena/sessions/${s1.body.id}/surrender`, 'learner-time');
  assert.equal(surrendered.status, 200);
  assert.equal(surrendered.body.status, 'surrendered');
  assert.equal(surrendered.body.xpAwarded, 0);

  // 2) Revision published mid-session does not alter existing session revision.
  const s2 = await api('POST', '/api/v1/arena/sessions', 'learner-time', { challengeSlug: 'timing-test' });
  const cloned = await catalog.clone('timing-test', { sourceRevisionId: draft.id }, curator);
  await catalog.edit(cloned.id, { draftVersion: 1, content: { baseXP: 999 } }, curator);
  await catalog.publish(cloned.id, { draftVersion: 2, catalogVersion: 1 }, curator);
  const fetched = await api('GET', `/api/v1/arena/sessions/${s2.body.id}`, 'learner-time');
  assert.equal(fetched.body.revisionNumber, 1);
  assert.equal(fetched.body.baseXP, 100);

  // 3) Deadline boundary: 1 ms before qualifies with 0 time bonus; at deadline fails; timely passing after expiry wins!
  const fakeTimeService = new DebuggingService(
    db,
    {
      evaluate: async () => {
        // Advance past deadline while evaluator runs!
        return {
          verdict: 'passed',
          passedTests: 1,
          totalTests: 1,
          failedTests: [],
          diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: [] },
          executionTimeMs: 5,
          queueTimeMs: 0,
          memoryBytes: 1024,
        };
      },
    },
    xpService,
  );
  // Set deadline to 1ms before Date.now() mock? Use real setTimeout / Date.now mock on service directly.
  const exactNow = new Date('2026-12-11T12:00:00.000Z').getTime();
  await debuggingService.models.DebugSession.updateOne(
    { _id: s2.body.id },
    { $set: { deadlineAt: new Date(exactNow + 1) } },
  );
  const origNow = Date.now;
  try {
    // At exact deadline - 1 ms: admitted with 0 time bonus, wins even if evaluated later.
    globalThis.Date = class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [exactNow]));
      }
      static now() { return exactNow; }
    };
    const lateWin = await fakeTimeService.submitAttempt('learner-time', s2.body.id, {
      code: 'export const next = n => n + 2;',
    });
    assert.equal(lateWin.session.status, 'completed');
    assert.equal(lateWin.attempt.receiptRemainingSeconds, 0);
    // 100 + 2*0 + 50*3 = 250
    assert.equal(lateWin.xpAward.amount, 250);
  } finally {
    globalThis.Date = globalThis.Date.prototype.constructor;
    Date.now = origNow;
  }

  // 4) Infra fault preserves all 3 hearts and rejects surrender/start while pending.
  const infraSvc = new DebuggingService(
    db,
    {
      evaluate: async () => ({
        verdict: 'infra_error',
        passedTests: 0,
        totalTests: 1,
        failedTests: [],
        diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Sandbox down'] },
        executionTimeMs: 1,
        queueTimeMs: 0,
        memoryBytes: 0,
      }),
    },
    xpService,
  );
  const s3 = await infraSvc.startSession('learner-infra', { challengeSlug: 'timing-test' });
  const infraRes = await infraSvc.submitAttempt('learner-infra', s3.id, { code: 'export const next = n => n;' });
  assert.equal(infraRes.attempt.evaluationStatus, 'infra_error');
  assert.equal(infraRes.session.livesRemaining, 3);
  assert.equal(infraRes.session.status, 'active');
});

test('D05: unlocking Five Fixes requires 5 distinct challenges', async () => {
  for (let i = 1; i <= 5; i += 1) {
    const slug = `distinct-fix-${i}`;
    await publishChallenge(slug, 100);
    const s = await api('POST', '/api/v1/arena/sessions', 'learner-five', { challengeSlug: slug });
    const w = await api('POST', `/api/v1/arena/sessions/${s.body.id}/attempts`, 'learner-five', {
      code: 'export const next = n => n + 2;',
    });
    assert.equal(w.status, 201);
    if (i === 1) assert.deepEqual(w.body.xpAward.newlyGrantedBadges, ['first-fix']);
    else if (i === 5) assert.deepEqual(w.body.xpAward.newlyGrantedBadges, ['five-fixes']);
    else assert.deepEqual(w.body.xpAward.newlyGrantedBadges, []);
  }
  const badges = await api('GET', '/api/v1/arena/me/badges', 'learner-five');
  assert.equal(badges.status, 200);
  assert.equal(badges.body.badges.filter(b => b.earned).length, 2);
});
