import cors from 'cors';
import express from 'express';
import mongoose from 'mongoose';
import { arenaSessionRouter } from './arena/routes.js';
import { DebuggingService, type SessionRealtimePublisher } from './arena/service.js';
import { ChallengeCatalog } from './challenges/catalog.js';
import { challengeRouters } from './challenges/routes.js';
import { verifyDatabase } from './config/database.js';
import type { IdentityConfig } from './config/identity.js';
import { DockerEvaluator } from './evaluator/docker-evaluator.js';
import { leaderboardRouters } from './leaderboard/routes.js';
import { LeaderboardService, type LeaderboardScheduleConfig, type PublishResult } from './leaderboard/service.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { authentication, authorize } from './middleware/identity.js';
import { createMongoRateLimiter, rateLimit, type RateLimitStore } from './middleware/rate-limit.js';
import { progressionRouters } from './progression/routes.js';
import { XPService } from './progression/service.js';
import { retentionRouter } from './retention/routes.js';
import { RetentionService } from './retention/service.js';
import { healthRouter } from './routes/health.js';

interface AppOptions {
  frontendOrigin: string;
  nodeEnv: string;
  requestsPerMinute: number;
  identity?: IdentityConfig;
  mongoProbe?: () => Promise<unknown>;
  db?: mongoose.Connection;
  rateLimiter?: RateLimitStore;
  leaderboardSchedule?: LeaderboardScheduleConfig;
  allowUnscheduledLeaderboardRebuild?: boolean;
  onLeaderboardPublished?: (result: PublishResult) => void;
  realtime?: SessionRealtimePublisher;
}

export interface AppModules {
  catalog?: ChallengeCatalog;
  xpService?: XPService;
  leaderboardService?: LeaderboardService;
  debuggingService?: DebuggingService;
  retentionService?: RetentionService;
}

export function createApp(options: AppOptions, catalogOrModules?: ChallengeCatalog | AppModules) {
  const modules: AppModules = catalogOrModules instanceof ChallengeCatalog
    ? { catalog: catalogOrModules }
    : (catalogOrModules ?? {});

  const db = options.db ?? mongoose.connection;
  const catalog = modules.catalog ?? new ChallengeCatalog(db);
  const xpService = modules.xpService ?? new XPService(db);
  const leaderboardService = modules.leaderboardService ?? new LeaderboardService(db, options.leaderboardSchedule);
  const debuggingService = modules.debuggingService ?? new DebuggingService(
    db,
    new DockerEvaluator(),
    xpService,
    { realtime: options.realtime },
  );
  const retentionService = modules.retentionService ?? new RetentionService(db);
  const rateLimiter = options.rateLimiter ?? createMongoRateLimiter(db);

  const app = express();
  app.set('env', options.nodeEnv);
  app.disable('x-powered-by');
  app.use(cors({
    origin: [options.frontendOrigin],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
  }));
  app.use('/api/health', healthRouter(options.mongoProbe ?? verifyDatabase));
  app.use('/api', rateLimit(rateLimiter, options.requestsPerMinute));

  const authenticate = authentication(options.identity);
  const challenges = challengeRouters(catalog, authenticate);
  const progression = progressionRouters(xpService, authenticate);
  const leaderboards = leaderboardRouters(leaderboardService, authenticate, {
    allowUnscheduledRebuild: options.nodeEnv === 'development' && options.allowUnscheduledLeaderboardRebuild === true,
    onPublished: options.onLeaderboardPublished,
  });
  const retention = retentionRouter(retentionService, authenticate);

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
