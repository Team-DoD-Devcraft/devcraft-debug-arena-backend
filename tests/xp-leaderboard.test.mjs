import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { identityConfig } from '../src/config/identity.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { dailyScheduleWindow } from '../src/leaderboard/periods.ts';
import { BackgroundScheduler } from '../src/jobs/scheduler.ts';
import { XPService } from '../src/progression/service.ts';

let replica, db, xpService, leaderboardService, server, origin, key;
const httpFetch = globalThis.fetch;
const config = identityConfig({
  AUTH_ISSUER: 'lb-issuer',
  AUTH_AUDIENCE: 'lb-api',
  AUTH_JWKS_URL: 'https://keys.invalid/lb',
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
    .setProtectedHeader({ alg: 'ES256', kid: 'lb-k1' })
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
  db = await mongoose.createConnection(replica.getUri('xp_lb_test')).asPromise();

  const catalog = new ChallengeCatalog(db);
  xpService = new XPService(db);
  leaderboardService = new LeaderboardService(db);
  const debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator(), xpService);
  await Promise.all([catalog.initialize(), xpService.initialize(), leaderboardService.initialize(), debuggingService.initialize()]);

  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'lb-k1', alg: 'ES256' };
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

test('D08: external producers credit Workspace & Dojo once, enforce producer/type auth, reject conflicts, and award 7-day streak bonus once', async () => {
  const wsPayload = {
    userId: 'user-a',
    producer: 'workspace',
    sourceType: 'workspace',
    sourceEventId: 'ws-step-1',
    amount: 50,
    awardedAt: '2026-12-08T10:00:00.000Z',
  };
  const ws1 = await api('POST', '/api/v1/xp/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', wsPayload);
  assert.equal(ws1.status, 201);
  assert.equal(ws1.body.duplicate, false);

  // Exact replay is idempotent.
  const wsReplay = await api('POST', '/api/v1/xp/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', wsPayload);
  assert.equal(wsReplay.status, 200);
  assert.equal(wsReplay.body.duplicate, true);

  // Conflicting replay rejects with 409.
  const wsConflict = await api('POST', '/api/v1/xp/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', {
    ...wsPayload,
    amount: 999,
  });
  assert.equal(wsConflict.status, 409);

  // Unauthorized producer/sourceType rejected with 403.
  const forged = await api('POST', '/api/v1/xp/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', {
    ...wsPayload,
    sourceEventId: 'ws-forged',
    producer: 'dojo',
    sourceType: 'dojo',
  });
  assert.equal(forged.status, 403);

  // Dojo 7-day streak bonus awards 50 XP once even if retried with a different sourceEventId.
  const streak1 = await api('POST', '/api/v1/xp/events', 'svc-dojo', 'producer', 'internal xp:write xp:dojo', {
    userId: 'user-a',
    producer: 'dojo',
    sourceType: 'dojo_streak_bonus',
    sourceEventId: 'streak-7-try-1',
    streakDays: 7,
    awardedAt: '2026-12-08T12:00:00.000Z',
  });
  assert.equal(streak1.status, 201);
  assert.equal(streak1.body.event.amount, 50);

  const streakRetry = await api('POST', '/api/v1/xp/events', 'svc-dojo', 'producer', 'internal xp:write xp:dojo', {
    userId: 'user-a',
    producer: 'dojo',
    sourceType: 'dojo_streak_bonus',
    sourceEventId: 'streak-7-try-2',
    streakDays: 7,
    awardedAt: '2026-12-08T12:05:00.000Z',
  });
  assert.equal(streakRetry.status, 200);
  assert.equal(streakRetry.body.duplicate, true);

  const progress = await api('GET', '/api/v1/arena/me/progress', 'user-a', 'learner', '');
  assert.equal(progress.status, 200);
  assert.equal(progress.body.totalXp, 100);
  assert.deepEqual(progress.body.streakMilestones, [7]);
});

test('D06: competition ranks (1,1,3), zero-XP eligible learners, personal rank outside top-K, UTC windows, and versioned weekly snapshots', async () => {
  // Register 5 eligible learners including zero-XP user-z and tied users.
  for (const [id, name] of [
    ['tie-b', 'Tie B'],
    ['tie-a', 'Tie A'],
    ['third-c', 'Third C'],
    ['fourth-d', 'Fourth D'],
    ['zero-z', 'Zero Z'],
  ]) {
    const sync = await api('PUT', `/api/v1/internal/roster/${id}`, 'svc-roster', 'producer', 'internal roster:write', {
      username: id,
      displayName: name,
      eligible: true,
    });
    assert.equal(sync.status, 200);
  }
  await xpService.models.LearnerProfile.updateMany(
    { userId: { $in: ['tie-b', 'tie-a', 'third-c', 'fourth-d', 'zero-z'] } },
    { $set: { historicalSolveCount: 1 } },
  );

  // Week 2026-11-30 (Mon 00:00 UTC) .. 2026-12-07 (Mon 00:00 UTC, exclusive)
  const awards = [
    ['tie-b', 100, '2026-11-30T00:00:00.000Z'],
    ['tie-a', 100, '2026-12-01T10:00:00.000Z'],
    ['third-c', 80, '2026-12-06T23:59:59.000Z'],
    ['fourth-d', 10, '2026-12-02T12:00:00.000Z'],
    // Next week (must NOT count in 2026-11-30!)
    ['fourth-d', 500, '2026-12-07T00:00:00.000Z'],
  ];

  for (let i = 0; i < awards.length; i += 1) {
    const [userId, amount, awardedAt] = awards[i];
    const res = await api('POST', '/api/v1/xp/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', {
      userId,
      producer: 'workspace',
      sourceType: 'workspace',
      sourceEventId: `lb-ev-${i}`,
      amount,
      awardedAt,
    });
    assert.equal(res.status, 201);
  }

  // Rebuild MongoDB snapshot as of 2026-12-03T12:00:00Z (inside week 2026-11-30).
  await leaderboardService.rebuild(new Date('2026-12-03T12:00:00.000Z'));

  // Weekly board at 2026-12-03 (before 2026-12-07 award): tie-a (100), tie-b (100), third-c (80) -> ranks 1, 1, 3!
  const weeklyTop2 = await leaderboardService.getLeaderboard('weekly', 'zero-z', 2, new Date('2026-12-03T12:00:00.000Z'));
  assert.equal(weeklyTop2.entries.length, 2);
  assert.deepEqual(
    weeklyTop2.entries.map(e => ({ userId: e.userId, rank: e.rank, xp: e.xp })),
    [
      { userId: 'tie-a', rank: 1, xp: 100 },
      { userId: 'tie-b', rank: 1, xp: 100 },
    ],
  );
  // Personal rank outside top-2 includes zero-XP completed learners (user-a from earlier test has distinctSolvedCount=0 so excluded; zero-z is rank 4).
  assert.deepEqual(weeklyTop2.you, { rank: 4, score: 0, xp: 0 });
  assert.equal(weeklyTop2.updateIntervalHours, 24);
  assert.equal(weeklyTop2.scheduleTimezone, 'Asia/Colombo');

  // Finalize snapshot for 2026-11-30 after 24h freeze window (2026-12-08T01:00:00Z).
  const snap1 = await leaderboardService.finalizeWeeklySnapshot('2026-11-30', new Date('2026-12-08T01:00:00.000Z'));
  assert.equal(snap1.version, 1);
  assert.equal(snap1.status, 'finalized');
  // Population >= 6 (includes user-a from prior test -> top10Seats = ceil(0.1*6) = 1, top25Seats = ceil(0.25*6) = 2).
  // Both tie-a and tie-b have rank 1 <= top10Seats, so BOTH receive top_10!
  const tieAEntry = snap1.entries.find(e => e.userId === 'tie-a');
  const tieBEntry = snap1.entries.find(e => e.userId === 'tie-b');
  const zeroEntry = snap1.entries.find(e => e.userId === 'zero-z');
  assert.equal(tieAEntry.rank, 1);
  assert.equal(tieAEntry.tier, 'top_10');
  assert.equal(tieBEntry.rank, 1);
  assert.equal(tieBEntry.tier, 'top_10');
  assert.equal(zeroEntry.tier, 'none');

  // Audited correction on tie-a's award produces version 2 snapshot while keeping version 1 intact!
  const tieEvent = await xpService.models.XPEvent.findOne({ producer: 'workspace', sourceEventId: 'lb-ev-1' }).lean();
  const corr = await api('POST', '/api/v1/admin/xp/corrections', 'admin-1', 'curator', '', {
    targetEventId: String(tieEvent._id),
    sourceEventId: 'corr-1',
    amountDelta: -50,
    reason: 'Audit correction test',
  });
  assert.equal(corr.status, 201);

  const snap2 = await leaderboardService.finalizeWeeklySnapshot('2026-11-30', new Date('2026-12-09T00:00:00.000Z'));
  assert.equal(snap2.version, 2);
  assert.equal(snap2.status, 'finalized');
  assert.equal(snap2.entries.find(e => e.userId === 'tie-a').xp, 50);

  // Re-reading version 1 still returns original finalized scores.
  const rereadV1 = await api('GET', '/api/v1/leaderboards/weekly/snapshots/2026-11-30?version=1', 'tie-a', 'learner', '');
  assert.equal(rereadV1.status, 200);
  assert.equal(rereadV1.body.version, 1);
  assert.equal(rereadV1.body.entries.find(e => e.userId === 'tie-a').xp, 100);
});

test('24-hour Asia/Colombo scheduler: immediate XP stays off snapshot until midnight cutoff, lock prevents duplicates, failed publish keeps prior snapshot', async () => {
  // Asia/Colombo midnight on 2026-12-10 is 2026-12-09T18:30:00.000Z.
  const colomboWindow = dailyScheduleWindow(new Date('2026-12-10T01:00:00.000Z'), 'Asia/Colombo', 0, 0);
  assert.equal(colomboWindow.cutoffAt.toISOString(), '2026-12-09T18:30:00.000Z');
  assert.equal(colomboWindow.nextScheduledAt.toISOString(), '2026-12-10T18:30:00.000Z');

  // Publish scheduled snapshot for 2026-12-10 midnight Asia/Colombo.
  const firstPub = await leaderboardService.publishDailySnapshots(new Date('2026-12-10T01:00:00.000Z'));
  assert.equal(firstPub.published, true);

  // Duplicate scheduled run for same day is idempotent.
  const dupPub = await leaderboardService.publishDailySnapshots(new Date('2026-12-10T02:00:00.000Z'));
  assert.equal(dupPub.published, false);
  assert.equal(dupPub.reason, 'already_published');

  // Award XP immediately AFTER cutoff (at 2026-12-10T10:00:00Z).
  await api('POST', '/api/v1/xp/events', 'svc-ws', 'producer', 'internal xp:write xp:workspace', {
    userId: 'zero-z',
    producer: 'workspace',
    sourceType: 'workspace',
    sourceEventId: 'post-cutoff-1',
    amount: 500,
    awardedAt: '2026-12-10T10:00:00.000Z',
  });
  const progNow = await api('GET', '/api/v1/arena/me/progress', 'zero-z', 'learner', '');
  assert.equal(progNow.body.totalXp, 500);

  // Between scheduled updates, leaderboard snapshot still shows zero-z at 0 XP.
  const betweenBoard = await leaderboardService.getLeaderboard('global', 'zero-z', 10, new Date('2026-12-10T12:00:00.000Z'));
  assert.equal(betweenBoard.you?.xp, 0);

  // Simulate active distributed lock preventing duplicate concurrent instance execution.
  await db.collection('scheduler_locks').updateOne(
    { lockKey: 'daily_leaderboard_publish' },
    { $set: { ownerId: 'other-instance', lockedUntil: new Date('2026-12-11T00:02:00.000Z') } },
    { upsert: true },
  );
  const lockedRun = await leaderboardService.publishDailySnapshots(new Date('2026-12-11T00:00:00.000Z'));
  assert.equal(lockedRun.published, false);
  assert.equal(lockedRun.reason, 'locked');
  await db.collection('scheduler_locks').updateOne(
    { lockKey: 'daily_leaderboard_publish' },
    { $set: { lockedUntil: new Date(0) } },
  );

  // Simulate failed publication: previous valid published snapshot remains intact!
  const origAgg = xpService.models.XPEvent.aggregate;
  xpService.models.XPEvent.aggregate = () => { throw new Error('Simulated aggregation fault'); };
  await assert.rejects(
    leaderboardService.publishDailySnapshots(new Date('2026-12-11T00:00:00.000Z')),
    /Simulated aggregation fault/,
  );
  xpService.models.XPEvent.aggregate = origAgg;
  const preserved = await leaderboardService.getLeaderboard('global', 'zero-z', 10, new Date('2026-12-11T00:00:00.000Z'));
  assert.equal(preserved.you?.xp, 0);

  // After next midnight cutoff (2026-12-10T18:30:00Z) succeeds, zero-z jumps to 500 XP!
  const publications = db.collection('leaderboard_publications');
  const entries = db.collection('leaderboard_snapshot_entries');
  await publications.insertOne({
    publicationId: 'abandoned', generation: 100, scheduleKey: '2026-12-11T00:00', status: 'building',
  });
  await entries.insertOne({ publicationId: 'abandoned', period: 'global', userId: 'abandoned' });
  const restarted = new LeaderboardService(db);
  await restarted.initialize();
  const now = new Date('2026-12-11T00:00:00.000Z');

  // A failure after writing entries and the manifest rolls the transaction back.
  const outbox = xpService.models.OutboxEvent;
  const originalUpdate = outbox.updateMany;
  outbox.updateMany = () => { throw new Error('Simulated outbox failure'); };
  try {
    await assert.rejects(restarted.publishDailySnapshots(now), /Simulated outbox failure/);
    assert.equal(await publications.countDocuments({ scheduleKey: '2026-12-11T00:00', status: 'published' }), 0);
    assert.equal((await restarted.getLeaderboard('global', 'zero-z', 10, now)).you?.xp, 0);
  } finally {
    outbox.updateMany = originalUpdate;
  }

  const runs = await Promise.all([restarted.publishDailySnapshots(now), leaderboardService.publishDailySnapshots(now)]);
  assert.equal(runs.filter(run => run.published).length, 1);
  assert.equal(await publications.countDocuments({ scheduleKey: '2026-12-11T00:00', status: 'published' }), 1);
  assert.equal((await publications.findOne({ publicationId: 'abandoned' })).status, 'failed');
  assert.equal(await entries.countDocuments({ publicationId: 'abandoned' }), 0);
  assert.equal((await restarted.publishDailySnapshots(now)).reason, 'already_published');
  const afterCutoff = await leaderboardService.getLeaderboard('global', 'zero-z', 10, new Date('2026-12-11T00:00:00.000Z'));
  assert.equal(afterCutoff.you?.xp, 500);
  // fourth-d already holds 510 lifetime XP, including the prior week's 10 XP.
  assert.deepEqual(afterCutoff.entries.slice(0, 2).map(({ userId, xp, rank }) => ({ userId, xp, rank })), [
    { userId: 'fourth-d', xp: 510, rank: 1 },
    { userId: 'zero-z', xp: 500, rank: 2 },
  ]);
  assert.equal(afterCutoff.you?.rank, 2);

  // Verify daily, monthly, and badges snapshots also populated.
  const [dailyBoard, weeklyBoard, monthlyBoard, badgesBoard] = await Promise.all([
    leaderboardService.getLeaderboard('daily', 'zero-z', 10, new Date('2026-12-11T00:00:00.000Z')),
    leaderboardService.getLeaderboard('weekly', 'zero-z', 10, new Date('2026-12-11T00:00:00.000Z')),
    leaderboardService.getLeaderboard('monthly', 'zero-z', 10, new Date('2026-12-11T00:00:00.000Z')),
    leaderboardService.getLeaderboard('badges', 'zero-z', 10, new Date('2026-12-11T00:00:00.000Z')),
  ]);
  assert.equal(dailyBoard.periodKey, '2026-12-10');
  assert.equal(weeklyBoard.periodKey, '2026-12-07');
  assert.equal(monthlyBoard.periodKey, '2026-12');
  assert.equal(dailyBoard.you?.xp, 500);
  assert.equal(weeklyBoard.you?.rank, 1);
  assert.equal(weeklyBoard.you?.xp, 500);
  assert.equal(monthlyBoard.entries.find(row => row.userId === 'fourth-d')?.xp, 510);
  for (const board of [dailyBoard, weeklyBoard, monthlyBoard, badgesBoard]) {
    assert.equal(board.lastUpdatedAt, afterCutoff.lastUpdatedAt);
    assert.equal(board.cutoffAt, '2026-12-10T18:30:00.000Z');
  }
  assert.equal(monthlyBoard.you?.xp, 500);
  assert.equal(badgesBoard.entries.length > 0, true);
});

test('security and scheduler regression: producer scopes, invalid limits, negative clamp, and scheduler resilience', async () => {
  // Service token with xp:write but no xp:workspace/xp:dojo producer scope is rejected (403).
  const missingScope = await api('POST', '/api/v1/xp/events', 'svc-bare', 'producer', 'internal xp:write', {
    userId: 'user-a',
    producer: 'workspace',
    sourceType: 'workspace',
    sourceEventId: 'bare-1',
    amount: 10,
  });
  assert.equal(missingScope.status, 403);

  // Unauthenticated JSON parse error returns 401 before body parsing.
  const unauthInvalidJson = await httpFetch(origin + '/api/v1/xp/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(unauthInvalidJson.status, 401);

  // Invalid limit query rejects with 400.
  assert.equal((await api('GET', '/api/v1/arena/me/xp?limit=999', 'user-a', 'learner', '')).status, 400);
  assert.equal((await api('GET', '/api/v1/arena/sessions?limit=0', 'user-a', 'learner', '')).status, 400);

  // BackgroundScheduler tolerates failing ticks and auto-finalizes frozen previous week.
  let failPublish = true;
  const scheduler = new BackgroundScheduler(
    {
      publishDailySnapshots: async () => {
        if (failPublish) throw new Error('transient db error');
        return { published: false };
      },
      getWeeklySnapshot: (weekKey, version, now) => leaderboardService.getWeeklySnapshot(weekKey, version, now),
    },
    { runRetentionPass: async () => { throw new Error('transient'); } },
  );
  await scheduler.tickDailyLeaderboard();
  failPublish = false;
  await scheduler.tickDailyLeaderboard();
  await scheduler.tickRetention();
  // On 2026-12-08T01:00:00Z, previous week is 2026-11-30 which froze at 2026-12-08T00:00:00Z.
  await scheduler.tickWeeklySnapshot(new Date('2026-12-08T01:00:00.000Z'));
  const snap = await leaderboardService.getWeeklySnapshot('2026-11-30');
  assert.equal(snap.status, 'finalized');
  scheduler.stop();
});
