import cors from 'cors';
import express from 'express';
import mongoose from 'mongoose';
import { arenaSessionRouter } from './arena/routes.js';
import { DebuggingService, type SessionRealtimePublisher } from './arena/service.js';
import { ChallengeCatalog } from './challenges/catalog.js';
import { challengeRouters } from './challenges/routes.js';
import { verifyDatabase } from './config/database.js';
import type { IdentityConfig } from './config/identity.js';
import type { RedisStore } from './config/redis.js';
import { DockerEvaluator } from './evaluator/docker-evaluator.js';
import { leaderboardRouters } from './leaderboard/routes.js';
import { LeaderboardService } from './leaderboard/service.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { authentication, authorize } from './middleware/identity.js';
import { rateLimit } from './middleware/rate-limit.js';
import { progressionRouters } from './progression/routes.js';
import { XPService } from './progression/service.js';
import { retentionRouter } from './retention/routes.js';
import { RetentionService } from './retention/service.js';
import { healthRouter } from './routes/health.js';

type MinimalRedis = Pick<RedisStore, 'verify' | 'consume'> & Partial<RedisStore>;

interface AppOptions {
  frontendOrigin: string;
  nodeEnv: string;
  redis: MinimalRedis;
  requestsPerMinute: number;
  identity?: IdentityConfig;
  mongoProbe?: () => Promise<unknown>;
  db?: mongoose.Connection;
  realtime?: SessionRealtimePublisher;
}

export interface AppModules {
  catalog?: ChallengeCatalog;
  xpService?: XPService;
  leaderboardService?: LeaderboardService;
  debuggingService?: DebuggingService;
  retentionService?: RetentionService;
}

function leaderboardRedisAdapter(redis: MinimalRedis): Pick<
  RedisStore,
  'isReady' | 'get' | 'set' | 'del' | 'expire' | 'zadd' | 'zincrby' | 'zrem' | 'zscore' | 'zrevrangeWithScores' | 'zcount' | 'zcard'
> {
  if (
    typeof redis.isReady === 'function'
    && typeof redis.get === 'function'
    && typeof redis.set === 'function'
    && typeof redis.del === 'function'
    && typeof redis.expire === 'function'
    && typeof redis.zadd === 'function'
    && typeof redis.zincrby === 'function'
    && typeof redis.zrem === 'function'
    && typeof redis.zscore === 'function'
    && typeof redis.zrevrangeWithScores === 'function'
    && typeof redis.zcount === 'function'
    && typeof redis.zcard === 'function'
  ) {
    return redis as RedisStore;
  }
  const unavailable = async (): Promise<never> => {
    throw new Error('Redis leaderboard operations unavailable.');
  };
  return {
    isReady: () => false,
    get: unavailable,
    set: unavailable,
    del: unavailable,
    expire: unavailable,
    zadd: unavailable,
    zincrby: unavailable,
    zrem: unavailable,
    zscore: unavailable,
    zrevrangeWithScores: unavailable,
    zcount: unavailable,
    zcard: unavailable,
  };
}

export function createApp(options: AppOptions, catalogOrModules?: ChallengeCatalog | AppModules) {
  const modules: AppModules = catalogOrModules instanceof ChallengeCatalog
    ? { catalog: catalogOrModules }
    : (catalogOrModules ?? {});

  const db = options.db ?? mongoose.connection;
  const catalog = modules.catalog ?? new ChallengeCatalog(db);
  const xpService = modules.xpService ?? new XPService(db);
  const leaderboardService = modules.leaderboardService ?? new LeaderboardService(db, leaderboardRedisAdapter(options.redis));
  const debuggingService = modules.debuggingService ?? new DebuggingService(
    db,
    new DockerEvaluator(),
    xpService,
    {
      onWinSettled: async () => {
        await leaderboardService.flushOutbox().catch(() => {});
      },
      realtime: options.realtime,
    },
  );
  const retentionService = modules.retentionService ?? new RetentionService(db);

  const app = express();
  app.set('env', options.nodeEnv);
  app.disable('x-powered-by');
  app.use(cors({
    origin: [options.frontendOrigin],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
  }));
  app.use('/api/health', healthRouter(options.mongoProbe ?? verifyDatabase, options.redis.verify));
  app.use('/api', rateLimit(options.redis, options.requestsPerMinute));

  const authenticate = authentication(options.identity);
  const challenges = challengeRouters(catalog, authenticate);
  const progression = progressionRouters(xpService, authenticate, {
    onXPRecorded: async () => {
      await leaderboardService.flushOutbox().catch(() => {});
    },
    onRosterUpdated: async userId => {
      await leaderboardService.syncLearnerInActiveBoard(userId).catch(() => {});
    },
  });
  const leaderboards = leaderboardRouters(leaderboardService, authenticate);
  const retention = retentionRouter(retentionService, authenticate, {
    onLearnerErased: async () => {
      await leaderboardService.flushOutbox().catch(() => {});
    },
  });

  app.use('/api/v1/admin/arena', challenges.admin);
  app.use('/api/v1/admin/xp', progression.admin);
  app.use('/api/v1/arena/challenges', challenges.learner);
  app.use('/api/v1/arena/sessions', arenaSessionRouter(debuggingService, authenticate));
  app.use('/api/v1/arena/me', progression.learner);
  app.use('/api/v1/xp', progression.xpExternal);
  app.use('/api/v1/leaderboards', leaderboards.publicRouter);
  app.use('/api/v1/internal/leaderboards', leaderboards.internalRouter);
  app.use('/api/v1/internal/mentorship', leaderboards.mentorshipRouter);
  app.use('/api/v1/internal/roster', progression.internalRoster);
  app.use('/api/v1/internal', retention);

  app.use(express.json());
  app.get('/api/auth/me', authenticate, authorize(['learner', 'curator', 'service']),
    (_req, res) => {
      const { subject, access } = res.locals.principal!;
      res.set('Cache-Control', 'no-store').json({ subject, access });
    });
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
