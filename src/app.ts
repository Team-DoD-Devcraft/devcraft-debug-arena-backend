import { timingSafeEqual } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import mongoose from 'mongoose';
import { arenaSessionRouter } from './arena/routes.js';
import { DebuggingService, type SessionRealtimePublisher } from './arena/service.js';
import { ChallengeCatalog } from './challenges/catalog.js';
import { challengeRouters } from './challenges/routes.js';
import { verifyDatabase } from './config/database.js';
import type { IdentityConfig } from './config/identity.js';
import { UnavailableEvaluator } from './evaluator/unavailable.js';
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
  localDraftPreviewToken?: string;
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
    new UnavailableEvaluator(),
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

  const previewToken = options.localDraftPreviewToken;
  if (options.nodeEnv === 'development' && previewToken && /^[0-9a-f]{64}$/.test(previewToken)
      && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(options.frontendOrigin).hostname)) {
    app.get('/api/v1/local/arena/drafts', (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const peer = req.socket.remoteAddress;
      if (!peer || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(peer)
          || (req.headers.origin && req.headers.origin !== options.frontendOrigin)) {
        res.sendStatus(403); return;
      }
      const supplied = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from('Bearer ' + previewToken);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.status(401).json({ error: 'Local preview authorization required.' }); return;
      }
      catalog.localDraftPreview().then(result => res.json(result)).catch(next);
    });
  }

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
  app.get(['/api/auth/me', '/api/v1/arena/auth/me'], authenticate, authorize(['learner', 'curator', 'service']),
    (_req, res) => {
      const { subject, access } = res.locals.principal!;
      res.set('Cache-Control', 'no-store').json({ subject, access });
    });
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
