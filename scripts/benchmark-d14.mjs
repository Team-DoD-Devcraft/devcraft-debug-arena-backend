import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import RedisMock from 'ioredis-mock';
import { io as ioClient } from 'socket.io-client';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { identityConfig } from '../src/config/identity.ts';
import { createRedisStore } from '../src/config/redis.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';
import { XPService } from '../src/progression/service.ts';
import { RealtimeGateway } from '../src/realtime/gateway.ts';

class BenchmarkRedisMock extends RedisMock {
  get status() { return this.connected ? 'ready' : 'end'; }
}

function parseFlag(args, name, fallback) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[index].toFixed(2));
}

function stats(samples) {
  if (samples.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

export async function runBenchmark(options = {}) {
  const users = options.users ?? 10_000;
  const readers = options.readers ?? 100;
  const awardsPerSec = options.awardsPerSec ?? 10;
  const durationSeconds = options.durationSeconds ?? 600;
  const redisUrl = options.redisUrl ?? process.env.BENCHMARK_REDIS_URL ?? '';
  const usingRealRedis = Boolean(redisUrl);

  const replica = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.24',
      downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)),
    },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' },
  });
  const db = await mongoose.createConnection(replica.getUri('d14_benchmark')).asPromise();
  const redis = usingRealRedis
    ? createRedisStore(redisUrl)
    : createRedisStore('redis://localhost:6399', BenchmarkRedisMock);
  await redis.connect();

  const xpService = new XPService(db);
  const leaderboardService = new LeaderboardService(db, redis);
  await Promise.all([xpService.initialize(), leaderboardService.initialize()]);

  // Seed eligible user population in batches.
  const bulkDocs = [];
  for (let i = 0; i < users; i += 1) {
    bulkDocs.push({
      userId: `bench-user-${String(i).padStart(5, '0')}`,
      displayName: `Learner ${i}`,
      eligible: true,
      totalXP: i % 500,
      arenaXP: i % 300,
      openingBalanceXP: 0,
      distinctSolvedCount: i % 10,
      activeBadgeCount: i % 3,
      historicalSolveCount: 0,
      historicalBadgeCount: 0,
    });
  }
  await xpService.models.LearnerProfile.insertMany(bulkDocs, { ordered: false });
  await leaderboardService.rebuild();

  const config = identityConfig({
    AUTH_ISSUER: 'bench-issuer',
    AUTH_AUDIENCE: 'bench-api',
    AUTH_JWKS_URL: 'https://keys.invalid/bench',
    AUTH_ALGORITHMS: 'ES256',
    AUTH_ROLES_CLAIM: 'roles',
    AUTH_SCOPES_CLAIM: 'scope',
    AUTH_LEARNER_ROLES: 'learner',
    AUTH_CURATOR_ROLES: 'curator',
    AUTH_SERVICE_ROLES: 'producer',
    AUTH_SERVICE_SCOPES: 'internal',
  });
  const key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'bench-k1', alg: 'ES256' };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) === config.jwksUrl.href) {
      return Response.json({ keys: [jwk] });
    }
    return origFetch(url, init);
  };

  const makeJwt = (sub, role, scope) => new SignJWT({ roles: [role], scope })
    .setProtectedHeader({ alg: 'ES256', kid: 'bench-k1' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('30m')
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .sign(key.privateKey);

  const [readerToken, serviceToken] = await Promise.all([
    makeJwt('bench-user-00001', 'learner', 'read'),
    makeJwt('bench-svc', 'producer', 'internal xp:write xp:workspace'),
  ]);

  const app = createApp(
    {
      frontendOrigin: 'http://localhost:5173',
      nodeEnv: 'test',
      identity: config,
      redis,
      requestsPerMinute: 1_000_000,
      mongoProbe: async () => {},
      db,
    },
    { xpService, leaderboardService },
  );
  const server = createServer(app);
  const gateway = new RealtimeGateway(server, db, 'http://localhost:5173', config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  const socket = ioClient(origin, { auth: { token: readerToken }, reconnection: false });
  await once(socket, 'connect');
  const benchSessionId = new mongoose.Types.ObjectId().toHexString();
  await mongoose.connection; // keep lint clean
  await db.collection('debug_sessions').insertOne({
    _id: new mongoose.Types.ObjectId(benchSessionId),
    userId: 'bench-user-00001',
    challengeId: new mongoose.Types.ObjectId(),
    challengeSlug: 'bench-slug',
    revisionId: new mongoose.Types.ObjectId(),
    revisionNumber: 1,
    status: 'active',
    livesRemaining: 3,
    timeLimitSeconds: 300,
    baseXP: 100,
    startedAt: new Date(),
    deadlineAt: new Date(Date.now() + 300_000),
    stateVersion: 1,
    currentFiles: [],
    xpAwarded: 0,
  });
  await new Promise(resolve => socket.emit('session:join', { sessionId: benchSessionId }, resolve));

  const redisTop100Latencies = [];
  const apiLatencies = [];
  const socketLatencies = [];
  let totalRequests = 0;
  let failedRequests = 0;
  let awardCounter = 0;

  socket.on('xp.awarded', payload => {
    if (typeof payload.emittedAtMs === 'number') {
      socketLatencies.push(performance.now() - payload.emittedAtMs);
    }
  });

  const stopAt = Date.now() + durationSeconds * 1000;

  const readerLoop = async () => {
    while (Date.now() < stopAt) {
      const t0 = performance.now();
      totalRequests += 1;
      try {
        const res = await origFetch(`${origin}/api/v1/leaderboards/global?limit=100`, {
          headers: { Authorization: `Bearer ${readerToken}` },
        });
        if (!res.ok) failedRequests += 1;
        else await res.json();
      } catch {
        failedRequests += 1;
      }
      apiLatencies.push(performance.now() - t0);

      const r0 = performance.now();
      try {
        await leaderboardService.getLeaderboard('global', 'bench-user-00001', 100);
        redisTop100Latencies.push(performance.now() - r0);
      } catch {
        // counted via errors if any
      }
      await new Promise(r => setTimeout(r, 100));
    }
  };

  const awardIntervalMs = Math.max(10, Math.floor(1000 / awardsPerSec));
  const awardTimer = setInterval(async () => {
    if (Date.now() >= stopAt) return;
    const seq = ++awardCounter;
    const targetUser = `bench-user-${String(seq % users).padStart(5, '0')}`;
    totalRequests += 1;
    try {
      const res = await origFetch(`${origin}/api/v1/xp/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${serviceToken}`,
        },
        body: JSON.stringify({
          userId: targetUser,
          producer: 'workspace',
          sourceType: 'workspace',
          sourceEventId: `d14-${seq}`,
          amount: 25,
        }),
      });
      if (!res.ok) failedRequests += 1;
      gateway.publishSessionEvent(benchSessionId, 'xp.awarded', seq + 1, {
        awardId: `d14-${seq}`,
        amount: 25,
        emittedAtMs: performance.now(),
      });
    } catch {
      failedRequests += 1;
    }
  }, awardIntervalMs);

  try {
    await Promise.all(Array.from({ length: readers }, () => readerLoop()));
  } finally {
    clearInterval(awardTimer);
    socket.close();
    globalThis.fetch = origFetch;
    await gateway.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await redis.disconnect();
    await db.close();
    await replica.stop();
  }

  const availabilityPct = totalRequests > 0
    ? Number((((totalRequests - failedRequests) / totalRequests) * 100).toFixed(3))
    : 100;
  const redisStats = stats(redisTop100Latencies);
  const apiStats = stats(apiLatencies);
  const socketStats = stats(socketLatencies);

  return {
    config: { users, readers, awardsPerSec, durationSeconds, backingRedis: usingRealRedis ? 'redis' : 'ioredis-mock' },
    targets: { top100MaxMs: 50, socketMaxMs: 100, availabilityMinPct: 99.5 },
    results: {
      totalRequests,
      failedRequests,
      availabilityPct,
      redisTop100: redisStats,
      apiLeaderboard: apiStats,
      socketBroadcast: socketStats,
      passedAllTargets:
        usingRealRedis &&
        durationSeconds >= 600 &&
        redisStats.maxMs <= 50 &&
        socketStats.maxMs <= 100 &&
        availabilityPct >= 99.5,
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const report = await runBenchmark({
    users: parseFlag(args, '--users', 10_000),
    readers: parseFlag(args, '--readers', 100),
    awardsPerSec: parseFlag(args, '--awards-per-sec', 10),
    durationSeconds: parseFlag(args, '--duration-seconds', 600),
  });
  console.log(JSON.stringify(report, null, 2));
}
