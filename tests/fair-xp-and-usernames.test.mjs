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
import { identityConfig } from '../src/config/identity.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { reconcileHistoricalRewards } from '../src/scripts/reconcile-rewards.ts';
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
  evidenceId: 'fair-xp-cert',
  starterFailedIntendedTest: true,
  referencePassedAll: true,
});

async function makeToken(subject, username, role = 'learner') {
  return new SignJWT({ roles: [role], scope: 'read', ...(username ? { username } : {}) })
    .setProtectedHeader({ alg: 'ES256', kid: 'arena-k1' })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('10m')
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .sign(key.privateKey);
}

async function api(method, path, subject, body, username) {
  const headers = { Authorization: `Bearer ${await makeToken(subject, username)}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await httpFetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function publishChallenge(slug, baseXP = 300) {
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
  return { draft };
}

before(async () => {
  key = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(key.publicKey);
  jwk.kid = 'arena-k1';
  jwk.use = 'sig';
  jwk.alg = 'ES256';

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === config.jwksUrl.toString()) {
      return Response.json({ keys: [jwk] });
    }
    return httpFetch(input, init);
  };

  replica = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.24',
      downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
    },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
  });
  db = await mongoose.createConnection(replica.getUri('devcraft_arena_fair_xp_test')).asPromise();

  catalog = new ChallengeCatalog(db, async expected => passedCert(expected));
  xpService = new XPService(db);
  leaderboardService = new LeaderboardService(db);
  debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator({ timeoutMs: 3000 }), xpService);

  await Promise.all([
    catalog.initialize(),
    xpService.initialize(),
    leaderboardService.initialize(),
    debuggingService.initialize(),
  ]);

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
  server = app.listen(0);
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  globalThis.fetch = httpFetch;
  await server?.close();
  await db?.close();
  await replica?.stop();
});

test('permanent 3-attempt XP forfeiture persists across sessions and practice completions award 0 XP', async () => {
  await publishChallenge('exhaust-test', 300);

  // Session 1: fail twice (3 -> 1 remaining reward life), then surrender.
  const s1 = await api('POST', '/api/v1/arena/sessions', 'learner-exhaust', { challengeSlug: 'exhaust-test' }, 'alex-dev');
  assert.equal(s1.status, 201);
  assert.equal(s1.body.livesRemaining, 3);

  const f1 = await api('POST', `/api/v1/arena/sessions/${s1.body.id}/attempts`, 'learner-exhaust', { code: 'export const next = n => n;' }, 'alex-dev');
  assert.equal(f1.status, 201);
  assert.notEqual(f1.body.attempt.evaluationStatus, 'infra_error', JSON.stringify(f1.body.attempt));
  assert.equal(f1.body.session.livesRemaining, 2);

  const f2 = await api('POST', `/api/v1/arena/sessions/${s1.body.id}/attempts`, 'learner-exhaust', { code: 'export const next = n => n;' }, 'alex-dev');
  assert.equal(f2.status, 201);
  assert.equal(f2.body.session.livesRemaining, 1);

  const surr = await api('POST', `/api/v1/arena/sessions/${s1.body.id}/surrender`, 'learner-exhaust', undefined, 'alex-dev');
  assert.equal(surr.status, 200);

  // Session 2: starts with only 1 remaining reward life (not reset to 3!).
  const s2 = await api('POST', '/api/v1/arena/sessions', 'learner-exhaust', { challengeSlug: 'exhaust-test' }, 'alex-dev');
  assert.equal(s2.status, 201);
  assert.equal(s2.body.livesRemaining, 1);
  assert.equal(s2.body.practiceMode, false);

  // 3rd failure permanently exhausts reward eligibility.
  const f3 = await api('POST', `/api/v1/arena/sessions/${s2.body.id}/attempts`, 'learner-exhaust', { code: 'export const next = n => n;' }, 'alex-dev');
  assert.equal(f3.status, 201);
  assert.equal(f3.body.session.status, 'no_lives');

  // Session 3: enters Practice Mode (0 XP) even when completed successfully.
  const s3 = await api('POST', '/api/v1/arena/sessions', 'learner-exhaust', { challengeSlug: 'exhaust-test' }, 'alex-dev');
  assert.equal(s3.status, 201);
  assert.equal(s3.body.practiceMode, true);
  assert.equal(s3.body.rewardStatus, 'exhausted');

  const practiceWin = await api('POST', `/api/v1/arena/sessions/${s3.body.id}/attempts`, 'learner-exhaust', { code: 'export const next = n => n + 2;' }, 'alex-dev');
  assert.equal(practiceWin.status, 201);
  assert.equal(practiceWin.body.session.status, 'completed');
  assert.equal(practiceWin.body.xpAward.amount, 0);
  assert.equal(practiceWin.body.xpAward.practiceMode, true);

  const progress = await api('GET', '/api/v1/arena/me/progress', 'learner-exhaust', undefined, 'alex-dev');
  assert.equal(progress.body.totalXp, 0);
  assert.equal(progress.body.solved, 1);
});

test('leaderboard excludes learners without completions, includes 0-XP practice completions, and displays trusted usernames', async () => {
  await publishChallenge('lb-eligibility', 200);
  const sFail = await api('POST', '/api/v1/arena/sessions', 'unsolved-sub-id', { challengeSlug: 'lb-eligibility' }, 'unsolved-user');
  assert.equal(sFail.status, 201);
  await api('POST', `/api/v1/arena/sessions/${sFail.body.id}/attempts`, 'unsolved-sub-id', { code: 'export const next = n => n;' }, 'unsolved-user');
  await api('POST', `/api/v1/arena/sessions/${sFail.body.id}/surrender`, 'unsolved-sub-id', undefined, 'unsolved-user');

  const sWin = await api('POST', '/api/v1/arena/sessions', '65f000000000000000000001', { challengeSlug: 'lb-eligibility' }, 'anuMax');
  assert.equal(sWin.status, 201);
  await api('POST', `/api/v1/arena/sessions/${sWin.body.id}/attempts`, '65f000000000000000000001', { code: 'export const next = n => n + 2;' }, 'anuMax');

  await leaderboardService.rebuild(new Date());

  const board = await api('GET', '/api/v1/leaderboards/global?limit=25', 'unsolved-sub-id', undefined, 'unsolved-user');
  assert.equal(board.status, 200);
  assert.equal(board.body.you, null);
  assert.ok(!board.body.entries.some(e => e.userId === 'unsolved-sub-id'));

  const winnerEntry = board.body.entries.find(e => e.userId === '65f000000000000000000001');
  const practiceEntry = board.body.entries.find(e => e.userId === 'learner-exhaust');
  assert.equal(winnerEntry?.displayName, 'anuMax');
  assert.equal(practiceEntry?.displayName, 'alex-dev');
  assert.equal(practiceEntry?.xp, 0);
});

test('reconcileHistoricalRewards supports safe dry-run and idempotent apply without duplicating XP', async () => {
  const dryRun = await reconcileHistoricalRewards(db, { apply: false });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.created, 0);

  const firstApply = await reconcileHistoricalRewards(db, { apply: true });
  assert.equal(firstApply.dryRun, false);

  const secondApply = await reconcileHistoricalRewards(db, { apply: true });
  assert.equal(secondApply.created, 0);
  assert.equal(secondApply.skipped, secondApply.pairsScanned);
});

test('winning transaction rolls back ChallengeRewardState if XPEvent write fails, and retry awards XP once', async () => {
  const { ChallengeError } = await import('../src/challenges/validation.ts');
  await publishChallenge('atomic-win', 250);
  const started = await api('POST', '/api/v1/arena/sessions', 'learner-atomic', { challengeSlug: 'atomic-win' }, 'atomic-user');
  assert.equal(started.status, 201);

  // Simulate a transient failure inside recordArenaWin mid-transaction.
  const origRecordWin = xpService.recordArenaWin.bind(xpService);
  let failOnce = true;
  xpService.recordArenaWin = async (input, session) => {
    if (failOnce) {
      failOnce = false;
      throw new ChallengeError(503, 'Simulated transient XP ledger failure');
    }
    return origRecordWin(input, session);
  };

  try {
    const failedWin = await api(
      'POST',
      `/api/v1/arena/sessions/${started.body.id}/attempts`,
      'learner-atomic',
      { code: 'export const next = n => n + 2;' },
      'atomic-user',
    );
    assert.ok(failedWin.status === 503 || failedWin.status === 422);
    assert.equal(failOnce, false);
  } finally {
    xpService.recordArenaWin = origRecordWin;
  }

  // Reward state and XPEvent must NOT be committed after rollback.
  const rewardAfterRollback = await debuggingService.models.ChallengeRewardState.findOne({
    userId: 'learner-atomic',
    challengeSlug: 'atomic-win',
  }).lean();
  assert.equal(rewardAfterRollback?.rewardStatus, 'available');
  const xpCountAfterRollback = await xpService.models.XPEvent.countDocuments({ userId: 'learner-atomic' });
  assert.equal(xpCountAfterRollback, 0);

  // Recover the interrupted pending attempt (30s timeout recovery) and retry winning submission.
  await debuggingService.models.DebugAttempt.updateMany(
    { sessionId: started.body.id, evaluationStatus: 'pending' },
    { $set: { submittedAt: new Date(Date.now() - 35_000) } },
  );
  const recovered = await api('GET', `/api/v1/arena/sessions/${started.body.id}`, 'learner-atomic', undefined, 'atomic-user');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.status, 'active');

  const retryWin = await api(
    'POST',
    `/api/v1/arena/sessions/${started.body.id}/attempts`,
    'learner-atomic',
    { code: 'export const next = n => n + 2;' },
    'atomic-user',
  );
  assert.equal(retryWin.status, 201);
  assert.equal(retryWin.body.session.status, 'completed');
  assert.ok(retryWin.body.xpAward.amount >= 250);
  const finalXpCount = await xpService.models.XPEvent.countDocuments({ userId: 'learner-atomic' });
  assert.equal(finalXpCount, 1);
});

test('reconcileHistoricalRewards locks no_lives and ambiguous completed sessions into practice mode', async () => {
  const { draft } = await publishChallenge('reconcile-ambiguous', 200);
  const challengeDoc = await debuggingService.models.DebugSession.db
    .collection('debug_challenges')
    .findOne({ slug: 'reconcile-ambiguous' });
  const now = new Date();

  // Historical no_lives session without attempts + historical completed session without ChallengeSolve/XPEvent.
  await debuggingService.models.DebugSession.create([
    {
      userId: 'hist-nolives',
      challengeId: challengeDoc._id,
      challengeSlug: 'reconcile-ambiguous',
      revisionId: draft.id,
      revisionNumber: 1,
      status: 'no_lives',
      livesRemaining: 0,
      timeLimitSeconds: 300,
      baseXP: 200,
      startedAt: now,
      deadlineAt: now,
      settledAt: now,
    },
    {
      userId: 'hist-ambig',
      challengeId: challengeDoc._id,
      challengeSlug: 'reconcile-ambiguous',
      revisionId: draft.id,
      revisionNumber: 1,
      status: 'completed',
      livesRemaining: 2,
      timeLimitSeconds: 300,
      baseXP: 200,
      startedAt: now,
      deadlineAt: now,
      settledAt: now,
    },
  ]);

  const dryRun = await reconcileHistoricalRewards(db, { apply: false });
  assert.ok(dryRun.ambiguousCount >= 1);

  await reconcileHistoricalRewards(db, { apply: true });

  const sNoLives = await api('POST', '/api/v1/arena/sessions', 'hist-nolives', { challengeSlug: 'reconcile-ambiguous' }, 'hist-nl');
  assert.equal(sNoLives.status, 201);
  assert.equal(sNoLives.body.practiceMode, true);
  assert.equal(sNoLives.body.rewardStatus, 'exhausted');

  const sAmbig = await api('POST', '/api/v1/arena/sessions', 'hist-ambig', { challengeSlug: 'reconcile-ambiguous' }, 'hist-amb');
  assert.equal(sAmbig.status, 201);
  assert.equal(sAmbig.body.practiceMode, true);
  assert.equal(sAmbig.body.rewardStatus, 'claimed');
});

test('POST /internal/leaderboards/rebuild with force:true refreshes stale snapshots containing raw IDs and ineligible learners', async () => {
  const { leaderboardModels } = await import('../src/leaderboard/models.ts');
  const lbModels = leaderboardModels(db);
  const oldPubId = 'pub-legacy-stale-1';
  const staleTime = new Date();

  // Seed an old published snapshot containing a raw MongoDB ID and an ineligible learner.
  await lbModels.LeaderboardPublication.create({
    publicationId: oldPubId,
    generation: 99,
    scheduleKey: 'legacy-stale-slot',
    timeZone: 'Asia/Colombo',
    cutoffAt: staleTime,
    publishedAt: staleTime,
    nextScheduledAt: new Date(staleTime.getTime() + 86_400_000),
    eligiblePopulation: 2,
    status: 'published',
  });
  await lbModels.LeaderboardSnapshotEntry.create([
    {
      publicationId: oldPubId,
      period: 'global',
      periodKey: 'all',
      userId: '65f000000000000000000001',
      displayName: '65f000000000000000000001',
      score: 200,
      xp: 200,
      rank: 1,
    },
    {
      publicationId: oldPubId,
      period: 'global',
      periodKey: 'all',
      userId: 'unsolved-sub-id',
      displayName: 'unsolved-sub-id',
      score: 0,
      xp: 0,
      rank: 2,
    },
  ]);

  // Synchronize username via internal roster batch API and rebuild with force: true.
  const curatorToken = await makeToken('arena-curator', undefined, 'curator');
  const syncRes = await httpFetch(`${origin}/api/v1/internal/roster/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${curatorToken}` },
    body: JSON.stringify({
      users: [
        { userId: '65f000000000000000000001', username: 'anushka-madhushan' },
        { userId: 'unsolved-sub-id', username: 'unsolved-user' },
      ],
    }),
  });
  assert.equal(syncRes.status, 200);

  const rebuildRes = await httpFetch(`${origin}/api/v1/internal/leaderboards/rebuild`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${curatorToken}` },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(rebuildRes.status, 200);
  const rebuildBody = await rebuildRes.json();
  assert.equal(Number(rebuildBody.generation), 100);

  // Subsequent API responses must exclude unsolved learners and show Central Auth usernames.
  const globalBoard = await api('GET', '/api/v1/leaderboards/global?limit=25', '65f000000000000000000001', undefined, 'anushka-madhushan');
  assert.equal(globalBoard.status, 200);
  assert.ok(!globalBoard.body.entries.some(e => e.userId === 'unsolved-sub-id'));
  assert.ok(!globalBoard.body.entries.some(e => /^[a-f0-9]{24}$/i.test(e.displayName)));
  const winner = globalBoard.body.entries.find(e => e.userId === '65f000000000000000000001');
  assert.equal(winner?.displayName, 'anushka-madhushan');

  // Historical snapshot (generation 99) remains preserved.
  const preservedOld = await lbModels.LeaderboardPublication.findOne({ publicationId: oldPubId }).lean();
  assert.equal(preservedOld?.status, 'published');
});
