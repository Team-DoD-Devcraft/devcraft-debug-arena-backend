import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { RedisStore } from '../config/redis.js';

export function rateLimit(store: Pick<RedisStore, 'consume'>, limit: number): RequestHandler {
  return async (req, res, next) => {
    const client = createHash('sha256').update(req.ip ?? req.socket.remoteAddress ?? 'unknown').digest('hex');
    try {
      const { count, retryAfter } = await store.consume('dc:m03:rate:' + client, 60);
      if (count > limit) {
        res.set('Retry-After', String(retryAfter)).status(429).json({ error: 'Too many requests' });
        return;
      }
    } catch {
      res.set('Retry-After', '3').status(503).json({ error: 'Service unavailable' });
      return;
    }
    next();
  };
}
