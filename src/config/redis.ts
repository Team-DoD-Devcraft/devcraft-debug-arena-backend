import { Redis } from 'ioredis';

export function redisUrl(env: NodeJS.ProcessEnv): string {
  const url = URL.parse(env.REDIS_URL ?? '');
  if (!url || !url.hostname || !['redis:', 'rediss:'].includes(url.protocol)
      || ((env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') && url.protocol !== 'rediss:')
      || !/^(?:\/\d*)?$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('Configure REDIS_URL with a Redis connection URL (TLS required in staging and production).');
  }
  return url.href;
}

// Set the expiry and read its remaining duration in the same Redis operation.
const countRequest = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('TTL', KEYS[1])}
`;

export function createRedisStore(url: string, Client = Redis) {
  const parsedUrl = URL.parse(url);
  const useTls = parsedUrl?.protocol === 'rediss:';
  const client = new Client(url, {
    lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false, commandTimeout: 2000, connectTimeout: 3000,
    retryStrategy: attempts => Math.min(100 * attempts, 3000),
    ...(useTls ? { tls: { minVersion: 'TLSv1.2', rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' } } : {}),
  });
  // Driver errors can contain connection details. Log state transitions only.
  client.on('error', () => {});
  client.on('close', () => console.info('Redis disconnected.'));
  client.on('ready', () => console.info('Redis ready.'));
  return {
    isReady() {
      return client.status === 'ready';
    },
    async connect() {
      try {
        await client.connect();
      } catch {
        // ioredis reconnects in the background. Probes and API calls fail closed.
        console.warn('Redis connection unavailable.');
      }
    },
    async verify() {
      if (client.status !== 'ready' || await client.ping() !== 'PONG') throw new Error('Redis unavailable.');
    },
    async consume(key: string, seconds: number) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      const reply = await client.eval(countRequest, 1, key, seconds);
      if (!Array.isArray(reply) || reply.length !== 2 || !reply.every(Number.isSafeInteger)
          || reply[0] < 1 || reply[1] < 0) throw new Error('Invalid Redis counter.');
      return { count: Number(reply[0]), retryAfter: Math.max(1, Number(reply[1])) };
    },
    async get(key: string) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      return client.get(key);
    },
    async set(key: string, value: string, ttlSeconds?: number) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      if (ttlSeconds !== undefined) {
        await client.set(key, value, 'EX', ttlSeconds);
      } else {
        await client.set(key, value);
      }
    },
    async del(...keys: string[]) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      if (keys.length > 0) await client.del(...keys);
    },
    async expire(key: string, seconds: number) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      await client.expire(key, seconds);
    },
    async zadd(key: string, entries: Array<{ score: number; member: string }>) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      if (entries.length === 0) return;
      const chunkSize = 500;
      for (let i = 0; i < entries.length; i += chunkSize) {
        const args: (string | number)[] = [];
        for (const entry of entries.slice(i, i + chunkSize)) {
          args.push(entry.score, entry.member);
        }
        await client.zadd(key, ...args);
      }
    },
    async zincrby(key: string, increment: number, member: string) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      const updated = await client.zincrby(key, increment, member);
      return Number(updated);
    },
    async zrem(key: string, ...members: string[]) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      if (members.length > 0) await client.zrem(key, ...members);
    },
    async zscore(key: string, member: string) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      const raw = await client.zscore(key, member);
      return raw === null ? null : Number(raw);
    },
    async zrevrangeWithScores(key: string, start: number, stop: number) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      const raw = await client.zrevrange(key, start, stop, 'WITHSCORES');
      const items: Array<{ member: string; score: number }> = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        items.push({ member: raw[i]!, score: Number(raw[i + 1]) });
      }
      return items;
    },
    async zcount(key: string, min: string | number, max: string | number) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      return Number(await client.zcount(key, min, max));
    },
    async zcard(key: string) {
      if (client.status !== 'ready') throw new Error('Redis unavailable.');
      return Number(await client.zcard(key));
    },
    async disconnect() {
      try {
        if (client.status === 'ready') await client.quit();
      } finally {
        client.disconnect();
      }
    },
  };
}

export type RedisStore = ReturnType<typeof createRedisStore>;
