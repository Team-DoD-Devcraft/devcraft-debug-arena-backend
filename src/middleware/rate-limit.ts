import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { Schema, type Connection, type InferSchemaType, type Model } from 'mongoose';

export interface RateLimitStore {
  initialize?: () => Promise<void>;
  consume: (key: string, seconds: number, now?: Date) => Promise<{ count: number; retryAfter: number }>;
}

const rateLimitCounterSchema = new Schema(
  {
    key: { type: String, required: true },
    count: { type: Number, required: true, min: 1 },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'rate_limit_counters', strict: 'throw' },
);
rateLimitCounterSchema.index({ key: 1 }, { unique: true });
rateLimitCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export function createMongoRateLimiter(connection: Connection): RateLimitStore {
  const Counter: Model<InferSchemaType<typeof rateLimitCounterSchema>> =
    (connection.models.RateLimitCounter as Model<InferSchemaType<typeof rateLimitCounterSchema>> | undefined)
    ?? connection.model<InferSchemaType<typeof rateLimitCounterSchema>>('RateLimitCounter', rateLimitCounterSchema);

  return {
    async initialize() {
      await Counter.init();
    },
    async consume(key: string, seconds: number, now = new Date()) {
      const nextExpiry = new Date(now.getTime() + seconds * 1000);
      const isExpiredExpr = {
        $or: [
          { $eq: [{ $ifNull: ['$expiresAt', null] }, null] },
          { $lte: ['$expiresAt', now] },
        ],
      };

      const doc = await Counter.findOneAndUpdate(
        { key },
        [
          {
            $set: {
              count: { $cond: [isExpiredExpr, 1, { $add: [{ $ifNull: ['$count', 0] }, 1] }] },
              expiresAt: { $cond: [isExpiredExpr, nextExpiry, '$expiresAt'] },
            },
          },
        ],
        { upsert: true, returnDocument: 'after', updatePipeline: true },
      ).lean();

      const count = doc?.count ?? 1;
      const expiresAtMs = doc?.expiresAt ? new Date(doc.expiresAt).getTime() : nextExpiry.getTime();
      const retryAfter = Math.max(1, Math.ceil((expiresAtMs - now.getTime()) / 1000));
      return { count, retryAfter };
    },
  };
}

export function rateLimit(store: Pick<RateLimitStore, 'consume'>, limit: number): RequestHandler {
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
