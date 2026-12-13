import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createTcpServer } from 'node:net';
import { createInterface } from 'node:readline';
import RedisMock from 'ioredis-mock';
import { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { createApp } from '../src/app.ts';
import { verifyDatabase } from '../src/config/database.ts';
import { createRedisStore, redisUrl } from '../src/config/redis.ts';
import { requestsPerMinute } from '../src/config/env.ts';
import { shutdown } from '../src/lifecycle.ts';
import { listen } from './http.mjs';

// The emulator runs the Lua script and shares keys between clients in this process.
// Its connection flag is boolean while ioredis exposes a status string.
class TestRedis extends RedisMock {
  get status() { return this.connected ? 'ready' : 'end'; }
}

test('the real Redis client fails closed on a broken loopback connection and shuts down', async t => {
  const broken = createTcpServer(socket => socket.destroy());
  broken.listen(0, '127.0.0.1');
  await once(broken, 'listening');
  t.after(() => new Promise(resolve => broken.close(resolve)));
  const store = createRedisStore('redis://127.0.0.1:' + broken.address().port);
  try {
    await store.connect();
    await assert.rejects(store.verify());
    await assert.rejects(store.consume('fixture', 60));
  } finally {
    await store.disconnect();
  }
});

test('ioredis reconnects after a dropped socket and stops reconnecting on shutdown', { timeout: 7000 }, async t => {
  const connections = [];
  const reconnectProbe = Promise.withResolvers();
  const allowRecovery = Promise.withResolvers();
  const readyAgain = Promise.withResolvers();
  class ObservedRedis extends Redis {
    constructor(...args) {
      super(...args);
      this.once('ready', () => this.once('ready', readyAgain.resolve));
    }
  }
  // This loopback peer implements only the ASCII Redis handshake, PING and QUIT.
  // Hold the second handshake to check readiness while the client is reconnecting.
  const peer = createTcpServer(socket => {
    connections.push(socket);
    const reconnect = connections.length > 1;
    let expected = 0;
    let args = [];
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on('line', line => {
      if (line.startsWith('*')) { expected = Number(line.slice(1)); args = []; return; }
      if (line.startsWith('$')) return;
      args.push(line);
      if (args.length !== expected) return;
      switch (args[0].toLowerCase()) {
        case 'info':
          if (reconnect) {
            reconnectProbe.resolve();
            allowRecovery.promise.then(() => socket.write('$0\r\n\r\n'));
          } else socket.write('$0\r\n\r\n');
          break;
        case 'ping': socket.write('+PONG\r\n'); break;
        case 'client': socket.write('+OK\r\n'); break;
        case 'quit': socket.end('+OK\r\n'); break;
        default: socket.write('-ERR unsupported test command\r\n');
      }
    });
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  const store = createRedisStore('redis://127.0.0.1:' + peer.address().port, ObservedRedis);
  t.after(async () => {
    allowRecovery.resolve();
    await store.disconnect();
    for (const socket of connections) socket.destroy();
    await new Promise(resolve => peer.close(resolve));
  });
  await store.connect();
  await store.verify();
  connections[0].destroy();
  await reconnectProbe.promise;
  await assert.rejects(store.verify());
  await assert.rejects(store.consume('fixture', 60));
  allowRecovery.resolve();
  await readyAgain.promise;
  await store.verify();
  const closed = once(connections[1], 'close');
  await store.disconnect();
  await closed;
  await assert.rejects(store.verify());
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(connections.length, 2);
});

test('failed Redis QUIT still releases the connection', async () => {
  class RefusesQuit extends TestRedis {
    constructor(...args) {
      super(...args);
      this.quit = async () => { throw new Error('QUIT failed'); };
    }
  }
  const store = createRedisStore('redis://localhost:6004', RefusesQuit);
  await store.connect();
  await store.verify();
  await assert.rejects(store.disconnect(), /QUIT failed/);
  await assert.rejects(store.verify());
});

test('Redis connects, pings, shares an expiring counter, and disconnects', async t => {
  const store = createRedisStore('redis://localhost:6001', TestRedis);
  t.after(store.disconnect);
  await assert.rejects(store.verify());
  await store.connect();
  await store.verify();
  const hits = await Promise.all(Array.from({ length: 4 }, () => store.consume('fixture', 60)));
  assert.deepEqual(hits.map(hit => hit.count).sort(), [1, 2, 3, 4]);
  for (const hit of hits) assert.ok(hit.retryAfter > 0 && hit.retryAfter <= 60);
  const peer = createRedisStore('redis://localhost:6001', TestRedis);
  await peer.connect();
  t.after(peer.disconnect);
  assert.equal((await peer.consume('fixture', 60)).count, 5);
  await store.disconnect();
  await assert.rejects(store.consume('fixture', 60));
  await assert.rejects(store.verify());
});

test('rate limiting returns 429 with Retry-After and recovers after expiry', async t => {
  const store = createRedisStore('redis://localhost:6002', TestRedis);
  await store.connect();
  t.after(store.disconnect);
  const app = createApp({ frontendOrigin: 'https://client.test', redis: store, nodeEnv: 'test',
    requestsPerMinute: 2, mongoProbe: async () => {} });
  const { base } = await listen(t, app);
  const request = (path, ip) => fetch(base + path, { headers: { 'X-Forwarded-For': ip } });
  assert.equal((await request('/api/unknown', '192.0.2.1')).status, 404);
  assert.equal((await request('/api/unknown', '192.0.2.2')).status, 404);
  const limited = await request('/api/unknown', '192.0.2.3');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await fetch(base + '/api/health/ready')).status, 200);
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await request('/api/unknown', '192.0.2.4')).status, 404);
});

test('liveness, dual dependency readiness, and fail-closed API behavior', async t => {
  const store = createRedisStore('redis://localhost:6003', TestRedis);
  let mongoReady = true;
  const app = createApp({ frontendOrigin: 'https://client.test', redis: store, nodeEnv: 'test',
    requestsPerMinute: 120, mongoProbe: async () => { if (!mongoReady) throw new Error('sensitive detail'); } });
  const { base } = await listen(t, app);
  const probe = async (path, status, body) => {
    const res = await fetch(base + path);
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), body);
  };
  await probe('/api/health', 200, { status: 'ok' });
  await probe('/api/health/ready', 503, { status: 'unavailable' });
  await probe('/api/auth/me', 503, { error: 'Service unavailable' });
  await store.connect();
  t.after(store.disconnect);
  await probe('/api/health/ready', 200, { status: 'ready' });
  await probe('/api/auth/me', 503, { error: 'Identity unavailable' });
  mongoReady = false;
  await probe('/api/health/ready', 503, { status: 'unavailable' });
  await probe('/api/health', 200, { status: 'ok' });
  const invalid = await fetch(base + '/api/unknown', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: '{' });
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

test('graceful shutdown drains an active request before releasing both stores', async t => {
  let finish;
  const started = Promise.withResolvers();
  const events = [];
  const { base, server } = await listen(t, (_req, res) => {
    finish = () => { events.push('response'); res.end('done'); };
    started.resolve();
  });
  const request = fetch(base);
  await started.promise;
  const closing = shutdown(server, async () => { events.push('redis'); }, async () => { events.push('mongo'); });
  assert.deepEqual(events, []);
  finish();
  await closing;
  assert.equal(await (await request).text(), 'done');
  assert.deepEqual(events, ['response', 'redis', 'mongo']);
  assert.equal(server.listening, false);
});

test('shutdown attempts Mongo cleanup even when Redis reports an error', async t => {
  const { server } = await listen(t, () => {});
  server.close();
  await once(server, 'close');
  const mongo = t.mock.fn(async () => {});
  await assert.rejects(shutdown(server, async () => { throw new Error('redis'); }, mongo), /shutdown failed/);
  assert.equal(mongo.mock.callCount(), 1);
});

test('configuration rejects unsafe Redis URLs and invalid rate limits', () => {
  assert.equal(redisUrl({ REDIS_URL: 'redis://127.0.0.1:6379' }), 'redis://127.0.0.1:6379');
  assert.throws(() => redisUrl({ NODE_ENV: 'production', REDIS_URL: 'redis://localhost' }));
  assert.throws(() => redisUrl({ REDIS_URL: 'rediss://example.test?tls=false' }));
  assert.throws(() => redisUrl({}));
  assert.equal(requestsPerMinute(), 120);
  for (const invalid of ['0', '-1', '10.5', 'infinite']) assert.throws(() => requestsPerMinute(invalid));
});
