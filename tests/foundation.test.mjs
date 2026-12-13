import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { createApp } from '../src/app.ts';
import { verifyDatabase } from '../src/config/database.ts';
import { leaderboardScheduleConfig, requestsPerMinute } from '../src/config/env.ts';
import { shutdown } from '../src/lifecycle.ts';
import { createMongoRateLimiter } from '../src/middleware/rate-limit.ts';
import { listen } from './http.mjs';

async function openRateLimitDatabases(t, clientCount = 1) {
  const replica = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.24',
      downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
    },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
  });
  const uri = replica.getUri('rate_limit_test');
  const databases = Array.from({ length: clientCount }, () => mongoose.createConnection(uri));
  t.after(async () => {
    try { await Promise.all(databases.map(db => db.close())); } finally { await replica.stop(); }
  });
  return Promise.all(databases.map(db => db.asPromise()));
}

test('MongoDB rate limiter atomically enforces window limits and expires before TTL cleanup', async t => {
  const [db] = await openRateLimitDatabases(t);

  const limiter = createMongoRateLimiter(db);
  await limiter.initialize();

  const t0 = new Date('2026-12-13T12:00:00.000Z');
  const hits = await Promise.all(Array.from({ length: 4 }, () => limiter.consume('client-key-1', 60, t0)));
  assert.deepEqual(hits.map(hit => hit.count).sort(), [1, 2, 3, 4]);
  for (const hit of hits) assert.ok(hit.retryAfter > 0 && hit.retryAfter <= 60);

  // Before MongoDB TTL deletes the doc, passing `t0 + 61s` resets count atomically to 1.
  const tExpired = new Date(t0.getTime() + 61_000);
  const reset = await limiter.consume('client-key-1', 60, tExpired);
  assert.equal(reset.count, 1);
  assert.equal(reset.retryAfter, 60);
});

test('HTTP rate limiting returns 429 with Retry-After and recovers after window reset', async t => {
  const counts = new Map();
  let windowEnd = Date.now() + 60_000;
  const app = createApp({
    frontendOrigin: 'https://client.test',
    nodeEnv: 'test',
    requestsPerMinute: 2,
    mongoProbe: async () => {},
    rateLimiter: {
      consume: async key => {
        if (Date.now() >= windowEnd) {
          counts.clear();
          windowEnd = Date.now() + 60_000;
        }
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return { count: next, retryAfter: Math.max(1, Math.ceil((windowEnd - Date.now()) / 1000)) };
      },
    },
  });
  const { base } = await listen(t, app);
  const request = path => fetch(base + path);
  assert.equal((await request('/api/unknown')).status, 404);
  assert.equal((await request('/api/unknown')).status, 404);
  const limited = await request('/api/unknown');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await fetch(base + '/api/health/ready')).status, 200);
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await request('/api/unknown')).status, 404);
});

test('HTTP rate limiting fails closed when the counter store rejects', async t => {
  const consume = t.mock.fn(async () => ({ count: 1, retryAfter: 60 }));
  const app = createApp({
    frontendOrigin: 'https://client.test',
    nodeEnv: 'test',
    requestsPerMinute: 2,
    rateLimiter: { consume },
  });
  const { base } = await listen(t, app);
  assert.equal((await fetch(base + '/api/unknown')).status, 404);

  consume.mock.mockImplementation(async () => { throw new Error('private counter-store error'); });
  const blocked = await fetch(base + '/api/unknown');
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('retry-after'), '3');
  assert.deepEqual(await blocked.json(), { error: 'Service unavailable' });
  assert.equal(consume.mock.callCount(), 2);
  assert.equal((await fetch(base + '/api/health')).status, 200);
});

test('HTTP rate limiting ignores spoofed X-Forwarded-For addresses', async t => {
  const [db] = await openRateLimitDatabases(t);
  await createMongoRateLimiter(db).initialize();
  const app = createApp({
    frontendOrigin: 'https://client.test',
    nodeEnv: 'test',
    requestsPerMinute: 2,
    db,
  });
  assert.equal(app.get('trust proxy'), false);
  const { base } = await listen(t, app);
  const request = address => fetch(base + '/api/unknown', { headers: { 'X-Forwarded-For': address } });

  assert.equal((await request('192.0.2.1')).status, 404);
  assert.equal((await request('192.0.2.2')).status, 404);
  const limited = await request('192.0.2.3');
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: 'Too many requests' });
});

test('independent API instances share a rate-limit quota through MongoDB', async t => {
  const [firstDb, secondDb] = await openRateLimitDatabases(t, 2);
  assert.notEqual(firstDb.getClient(), secondDb.getClient());
  await createMongoRateLimiter(firstDb).initialize();
  await createMongoRateLimiter(secondDb).initialize();

  const options = {
    frontendOrigin: 'https://client.test',
    nodeEnv: 'test',
    requestsPerMinute: 2,
  };
  const first = await listen(t, createApp({ ...options, db: firstDb }));
  const second = await listen(t, createApp({ ...options, db: secondDb }));
  const request = instance => fetch(instance.base + '/api/unknown');

  assert.equal((await request(first)).status, 404);
  assert.equal((await request(second)).status, 404);
  for (const instance of [first, second]) {
    const limited = await request(instance);
    assert.equal(limited.status, 429);
    const retryAfter = Number(limited.headers.get('retry-after'));
    assert.ok(retryAfter > 0 && retryAfter <= 60);
    assert.deepEqual(await limited.json(), { error: 'Too many requests' });
  }
});

test('liveness, MongoDB-only readiness, and fail-closed API behavior', async t => {
  let mongoReady = true;
  const app = createApp({
    frontendOrigin: 'https://client.test',
    nodeEnv: 'test',
    requestsPerMinute: 120,
    rateLimiter: { consume: async () => ({ count: 1, retryAfter: 60 }) },
    mongoProbe: async () => {
      if (!mongoReady) throw new Error('sensitive detail');
    },
  });
  const { base } = await listen(t, app);
  const probe = async (path, status, body) => {
    const res = await fetch(base + path);
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), body);
  };
  await probe('/api/health', 200, { status: 'ok' });
  await probe('/api/health/ready', 200, { status: 'ready' });
  await probe('/api/auth/me', 503, { error: 'Identity unavailable' });
  mongoReady = false;
  await probe('/api/health/ready', 503, { status: 'unavailable' });
  await probe('/api/health', 200, { status: 'ok' });
  const invalid = await fetch(base + '/api/unknown', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'Invalid JSON body' });
});

test('Mongo health checks the selected database and performs a bounded ping', async t => {
  const connection = mongoose.connection;
  const original = Object.getOwnPropertyDescriptors(connection);
  t.after(() => {
    for (const name of ['readyState', 'db']) {
      if (original[name]) Object.defineProperty(connection, name, original[name]);
      else delete connection[name];
    }
  });
  let state = mongoose.STATES.connected;
  Object.defineProperty(connection, 'readyState', { configurable: true, get: () => state });
  const db = { databaseName: 'devcraft_debug_arena', command: t.mock.fn(async () => ({ ok: 1 })) };
  Object.defineProperty(connection, 'db', { configurable: true, value: db });
  assert.equal(await verifyDatabase(), 'devcraft_debug_arena');
  assert.deepEqual(db.command.mock.calls[0].arguments, [{ ping: 1 }, { timeoutMS: 3000 }]);
  db.command.mock.mockImplementation(async () => { throw new Error('private'); });
  await assert.rejects(verifyDatabase(), /Could not reach MongoDB/);
  db.databaseName = 'wrong';
  await assert.rejects(verifyDatabase(), /unexpected database/);
  state = mongoose.STATES.disconnected;
  await assert.rejects(verifyDatabase(), /unavailable/);
});

test('graceful shutdown drains an active request before releasing MongoDB', async t => {
  let finish;
  const started = Promise.withResolvers();
  const events = [];
  const { base, server } = await listen(t, (_req, res) => {
    finish = () => { events.push('response'); res.end('done'); };
    started.resolve();
  });
  const request = fetch(base);
  await started.promise;
  const closing = shutdown(server, async () => { events.push('mongo'); });
  assert.deepEqual(events, []);
  finish();
  await closing;
  assert.equal(await (await request).text(), 'done');
  assert.deepEqual(events, ['response', 'mongo']);
  assert.equal(server.listening, false);
});

test('configuration validates leaderboard schedule defaults and rate limits', () => {
  assert.deepEqual(leaderboardScheduleConfig({}), { timeZone: 'Asia/Colombo', hour: 0, minute: 0 });
  assert.deepEqual(
    leaderboardScheduleConfig({ LEADERBOARD_TIMEZONE: 'UTC', LEADERBOARD_PUBLISH_HOUR: '6', LEADERBOARD_PUBLISH_MINUTE: '30' }),
    { timeZone: 'UTC', hour: 6, minute: 30 },
  );
  assert.throws(() => leaderboardScheduleConfig({ LEADERBOARD_TIMEZONE: 'Invalid/Zone' }));
  assert.throws(() => leaderboardScheduleConfig({ LEADERBOARD_PUBLISH_HOUR: '24' }));
  assert.equal(requestsPerMinute(), 120);
  for (const invalid of ['0', '-1', '10.5', 'infinite']) assert.throws(() => requestsPerMinute(invalid));
});
