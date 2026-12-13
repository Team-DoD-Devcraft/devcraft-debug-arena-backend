import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import RedisMock from 'ioredis-mock';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { evaluatorMode, optionalServiceUrl } from '../src/config/env.ts';
import { productionChallengeDrafts } from '../scripts/production-challenges.mjs';
import { identityConfig } from '../src/config/identity.ts';
import { createRedisStore, redisUrl } from '../src/config/redis.ts';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { RealtimeGateway } from '../src/realtime/gateway.ts';
import { content } from './challenge-fixtures.mjs';
import {
  ArenaApiError,
  createArenaApiClient,
  mapChallengeDetail,
  mapChallengeListItem,
} from '../../devcraft/src/modules/arena-simulator/services/arenaApi.ts';
import { connectArenaSessionSocket } from '../../devcraft/src/modules/arena-simulator/services/arenaSocket.ts';

class TestRedis extends RedisMock {
  get status() { return this.connected ? 'ready' : 'end'; }
}

let replica, db, redis, catalog, xpService, leaderboardService, debuggingService, gateway, server, origin, key;
const httpFetch = globalThis.fetch;
const curator = 'fixture-curator';
const config = identityConfig({
  AUTH_ISSUER: 'fe-issuer',
  AUTH_AUDIENCE: 'fe-api',
  AUTH_JWKS_URL: 'https://keys.invalid/fe',
  AUTH_ALGORITHMS: 'ES256',
  AUTH_ROLES_CLAIM: 'roles',
  AUTH_SCOPES_CLAIM: 'scope',
  AUTH_LEARNER_ROLES: 'learner',
  AUTH_CURATOR_ROLES: 'curator',
  AUTH_SERVICE_ROLES: 'producer',
  AUTH_SERVICE_SCOPES: 'internal',
});

async function makeToken(subject = 'fe-learner', role = 'learner') {
  return new SignJWT({ roles: [role], scope: 'read' })
    .setProtectedHeader({ alg: 'ES256', kid: 'fe-k1' })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('10m')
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
  db = await mongoose.createConnection(replica.getUri('fe_contract_test')).asPromise();
  redis = createRedisStore('redis://localhost:6396', TestRedis);
  await redis.connect();

  catalog = new ChallengeCatalog(db, async expected => ({
    ...expected,
    evidenceId: 'fe-cert',
    starterFailedIntendedTest: true,
    referencePassedAll: true,
  }));
  xpService = new XPService(db);
  leaderboardService = new LeaderboardService(db, redis);

  let proxyTarget;
  const proxy = {
    publishSessionEvent(sessionId, eventName, version, payload) {
      proxyTarget?.publishSessionEvent(sessionId, eventName, version, payload);
    },
  };
  debuggingService = new DebuggingService(db, new IsolatedProcessEvaluator({ timeoutMs: 3000 }), xpService, {
    onWinSettled: async () => { await leaderboardService.flushOutbox(); },
    realtime: proxy,
  });

  await Promise.all([
    catalog.initialize(),
    xpService.initialize(),
    debuggingService.initialize(),
    leaderboardService.initialize(),
  ]);

  const draft = await catalog.create({
    slug: 'fe-counter-bug',
    displayOrder: 0,
    content: content({
      starterFiles: [{ path: 'Counter.jsx', content: 'export const next = n => n + 1;' }],
      editablePaths: ['Counter.jsx'],
      guidance: {
        shortProblem: 'Add two per click.',
        bugLine: 'n + 1',
        practise: ['State updates'],
        hint: 'Add 2 instead of 1.',
        checkMessage: 'Counter adds 2.',
        insight: 'Functional updates prevent stale closures.',
        tip: 'Check increment amount.',
      },
    }),
  }, curator);
  await catalog.replaceTests(draft.id, {
    draftVersion: 1,
    cases: [{ testId: 'adds-two', description: 'Adds two', testScript: 'test("adds two", () => expect(observe(0)).toBe(2));' }],
    referenceFixDigest: 'sha256:' + 'b'.repeat(64),
  }, curator);
  await catalog.publish(draft.id, { draftVersion: 2, catalogVersion: 0 }, curator);

  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'fe-k1', alg: 'ES256' };
  globalThis.fetch = async (url, init) => {
    if (String(url) === config.jwksUrl.href) {
      return Response.json({ keys: [jwk] });
    }
    return httpFetch(url, init);
  };

  const app = createApp(
    {
      frontendOrigin: 'http://localhost:5173',
      nodeEnv: 'test',
      identity: config,
      redis,
      requestsPerMinute: 500,
      mongoProbe: async () => {},
      db,
      realtime: proxy,
    },
    { catalog, xpService, leaderboardService, debuggingService },
  );
  server = createServer(app);
  gateway = new RealtimeGateway(server, db, 'http://localhost:5173', config);
  proxyTarget = gateway;

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  globalThis.fetch = httpFetch;
  await gateway?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await redis?.disconnect();
  try { await db?.close(); } finally { await replica?.stop(); }
});

test('frontend arenaApi + arenaSocket complete full catalog, session recovery, submission, XP, leaderboard, and surrender lifecycle', async () => {
  const token = await makeToken('fe-learner-1', 'learner');
  const unauthClient = createArenaApiClient({ baseUrl: origin, tokenProvider: () => null, fetchImpl: httpFetch });
  await assert.rejects(
    unauthClient.listChallenges(),
    err => err instanceof ArenaApiError && err.code === 'unauthorized' && err.status === 401,
  );

  const client = createArenaApiClient({ baseUrl: origin, tokenProvider: () => token, fetchImpl: httpFetch });
  const me = await client.getAuthMe();
  assert.equal(me.subject, 'fe-learner-1');

  const list = await client.listChallenges({ limit: 20 });
  assert.equal(list.items.length, 1);
  const mappedCard = mapChallengeListItem(list.items[0]);
  assert.equal(mappedCard.id, 'fe-counter-bug');

  const detail = await client.getChallenge('fe-counter-bug');
  const mappedDetail = mapChallengeDetail(detail);
  assert.equal(mappedDetail.fileName, 'Counter.jsx');
  assert.equal(mappedDetail.hint, 'Add 2 instead of 1.');

  // Start session and connect Socket.IO client.
  const started = await client.startSession('fe-counter-bug');
  assert.equal(started.status, 'active');
  assert.equal(started.livesRemaining, 3);
  assert.ok(started.challenge);

  const socketEvents = [];
  const socketConn = connectArenaSessionSocket(
    started.id,
    {
      onSessionUpdated: ev => socketEvents.push({ type: 'session.updated', ev }),
      onAttemptEvaluated: ev => socketEvents.push({ type: 'attempt.evaluated', ev }),
      onDiagnosticsAvailable: ev => socketEvents.push({ type: 'diagnostics.available', ev }),
      onXpAwarded: ev => socketEvents.push({ type: 'xp.awarded', ev }),
    },
    { baseUrl: origin, tokenProvider: () => token, ioFactory: ioClient },
  );
  await new Promise(r => setTimeout(r, 150));

  // Recover active session (includes pinned challenge metadata).
  const recovered = await client.getActiveSession();
  assert.equal(recovered.id, started.id);
  assert.equal(recovered.challenge?.slug, 'fe-counter-bug');

  // Failing submission decrements lives 3 -> 2 and returns diagnostics.
  const failed = await client.submitAttempt(
    started.id,
    [{ path: 'Counter.jsx', content: 'export const next = n => n + 9;' }],
    'fe-key-1',
  );
  assert.equal(failed.attempt.evaluationStatus, 'failed_assertion');
  assert.equal(failed.session.livesRemaining, 2);

  // Winning submission earns XP bounty, unlocks badge, updates progress + leaderboards, and emits Socket.IO events.
  const won = await client.submitAttempt(
    started.id,
    [{ path: 'Counter.jsx', content: 'export const next = n => n + 2;' }],
    'fe-key-2',
  );
  assert.equal(won.session.status, 'completed');
  assert.ok(won.xpAward.amount >= 200);
  await new Promise(r => setTimeout(r, 150));

  assert.ok(socketEvents.some(e => e.type === 'attempt.evaluated'));
  assert.ok(socketEvents.some(e => e.type === 'xp.awarded'));
  socketConn.disconnect();

  const [progress, history, badges, globalBoard, weeklyBoard] = await Promise.all([
    client.getMyProgress(),
    client.getMyXpHistory(10),
    client.getMyBadges(),
    client.getLeaderboard('global', 10),
    client.getLeaderboard('weekly', 10),
  ]);
  assert.equal(progress.solved, 1);
  assert.equal(progress.arenaXp, won.xpAward.amount);
  assert.equal(history.items.length, 1);
  assert.equal(badges.badges[0].earned, true);
  assert.equal(globalBoard.you?.rank, 1);
  assert.equal(weeklyBoard.you?.rank, 1);

  // Surrender lifecycle on a new session.
  const s2 = await client.startSession('fe-counter-bug');
  const surrendered = await client.surrenderSession(s2.id);
  assert.equal(surrendered.status, 'surrendered');
  assert.equal(surrendered.xpAwarded, 0);
});

test('Task C production config enforces TLS Redis URLs and HTTPS integration endpoints', () => {
  assert.equal(redisUrl({ NODE_ENV: 'production', REDIS_URL: 'rediss://cache.example.test:6380' }), 'rediss://cache.example.test:6380');
  assert.throws(() => redisUrl({ NODE_ENV: 'production', REDIS_URL: 'redis://cache.example.test:6379' }));
  assert.throws(() =>
    optionalServiceUrl({ NODE_ENV: 'production', CENTRAL_ROSTER_URL: 'http://roster.internal/sync' }, 'CENTRAL_ROSTER_URL'),
  );
  assert.throws(() =>
    optionalServiceUrl(
      { NODE_ENV: 'production', MENTORSHIP_REWARD_WEBHOOK_URL: 'http://localhost:4000/rewards' },
      'MENTORSHIP_REWARD_WEBHOOK_URL',
    ),
  );
  assert.equal(
    optionalServiceUrl({ NODE_ENV: 'production', CENTRAL_ROSTER_URL: 'https://roster.example.test/sync' }, 'CENTRAL_ROSTER_URL')
      ?.origin,
    'https://roster.example.test',
  );
});

test('frontend arenaApi maps 403, 404, 409, 422, 429 Retry-After, and 503 responses', async () => {
  const cases = [
    { status: 403, expectedCode: 'forbidden', headers: { 'Content-Type': 'application/json' }, body: { error: 'Forbidden' } },
    { status: 404, expectedCode: 'not_found', headers: { 'Content-Type': 'application/json' }, body: { error: 'Not found' } },
    { status: 409, expectedCode: 'conflict', headers: { 'Content-Type': 'application/json' }, body: { error: 'Already active' } },
    { status: 422, expectedCode: 'validation', headers: { 'Content-Type': 'application/json' }, body: { error: 'Invalid input' } },
    {
      status: 429,
      expectedCode: 'rate_limited',
      headers: { 'Content-Type': 'application/json', 'Retry-After': '17' },
      body: { error: 'Slow down' },
      retryAfter: 17,
    },
    { status: 503, expectedCode: 'unavailable', headers: { 'Content-Type': 'application/json' }, body: { error: 'Redis down' } },
  ];

  for (const item of cases) {
    const client = createArenaApiClient({
      baseUrl: 'http://arena.invalid',
      tokenProvider: () => 'tok',
      fetchImpl: async () =>
        new Response(JSON.stringify(item.body), {
          status: item.status,
          headers: item.headers,
        }),
    });
    await assert.rejects(
      client.listChallenges(),
      err =>
        err instanceof ArenaApiError &&
        err.status === item.status &&
        err.code === item.expectedCode &&
        (item.retryAfter === undefined || err.retryAfterSeconds === item.retryAfter),
    );
  }
});

test('frontend connectArenaSessionSocket deduplicates repeated eventIds and invokes onReconnect after disconnect', async () => {
  const httpServer = createServer();
  const ioServer = new SocketIOServer(httpServer, { cors: { origin: '*' } });
  let joinCount = 0;
  let serverSocketRef = null;

  ioServer.on('connection', socket => {
    serverSocketRef = socket;
    socket.on('session:join', (_payload, ack) => {
      joinCount += 1;
      if (typeof ack === 'function') ack({ ok: true });
    });
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  const socketOrigin = `http://127.0.0.1:${address.port}`;

  const received = [];
  let reconnectCount = 0;
  const conn = connectArenaSessionSocket(
    'sess-dedup-1',
    {
      onAttemptEvaluated: ev => received.push(ev),
      onReconnect: sid => {
        if (sid === 'sess-dedup-1') reconnectCount += 1;
      },
    },
    {
      baseUrl: socketOrigin,
      tokenProvider: () => 'fake-token',
      ioFactory: ioClient,
    },
  );

  try {
    await new Promise(resolve => {
      const check = () => (joinCount >= 1 && serverSocketRef ? resolve() : setTimeout(check, 20));
      check();
    });

    const dupPayload = { eventId: 'evt-dup-1', sessionId: 'sess-dedup-1', version: 1, serverTime: new Date().toISOString() };
    serverSocketRef.emit('attempt.evaluated', dupPayload);
    serverSocketRef.emit('attempt.evaluated', dupPayload);
    serverSocketRef.emit('attempt.evaluated', { ...dupPayload, eventId: 'evt-other-session', sessionId: 'sess-other' });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(received.length, 1);

    // Simulate an unexpected transport drop so Socket.IO client auto-reconnects.
    if (serverSocketRef.conn?.transport?.socket?.terminate) {
      serverSocketRef.conn.transport.socket.terminate();
    } else if (typeof serverSocketRef.conn?.close === 'function') {
      serverSocketRef.conn.close();
    }
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 7000;
      const check = () => {
        if (reconnectCount >= 1 && joinCount >= 2) return resolve();
        if (Date.now() > deadline) return reject(new Error('Socket did not reconnect in time'));
        setTimeout(check, 30);
      };
      check();
    });
    assert.equal(reconnectCount, 1);
  } finally {
    conn.disconnect();
    await ioServer.close();
    await new Promise(resolve => httpServer.close(resolve));
  }
});

test('staging environment enforces Docker, TLS Redis, HTTPS services, central identity, and production challenge drafts validate', () => {
  assert.throws(() => evaluatorMode({ NODE_ENV: 'staging', EVALUATOR_MODE: 'isolated-process-dev' }));
  assert.throws(() => redisUrl({ NODE_ENV: 'staging', REDIS_URL: 'redis://cache.staging.internal:6379' }));
  assert.throws(() => identityConfig({ NODE_ENV: 'staging' }));
  assert.throws(() =>
    optionalServiceUrl({ NODE_ENV: 'staging', CENTRAL_ROSTER_URL: 'http://127.0.0.1:4000' }, 'CENTRAL_ROSTER_URL'),
  );

  const drafts = productionChallengeDrafts('sha256:' + 'c'.repeat(64));
  assert.equal(drafts.length, 4);
  assert.deepEqual(
    drafts.map(d => d.content.difficulty),
    ['Beginner', 'Intermediate', 'Intermediate', 'Advanced'],
  );
  assert.ok(drafts.every(d => d.suite.cases.length >= 2 && d.referenceFiles.length >= 1));
});
