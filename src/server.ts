import { once } from 'node:events';
import { createServer } from 'node:http';
import mongoose from 'mongoose';
import { DebuggingService, type SessionRealtimePublisher } from './arena/service.js';
import { createApp } from './app.js';
import { ChallengeCatalog } from './challenges/catalog.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import {
  certificationUrl,
  evaluatorMode,
  evaluatorTimeoutMs,
  evaluatorMaxConcurrency,
  evaluatorRuntimeDigest,
  evaluatorWorkerSecret,
  evaluatorWorkerUrl,
  leaderboardScheduleConfig,
  loadConfig,
  optionalServiceUrl,
  requestsPerMinute,
} from './config/env.js';
import { identityConfig } from './config/identity.js';
import { createHttpCertificationProvider, trustedDraftProvider } from './evaluator/certification-provider.js';
import { WorkerEvaluator } from './evaluator/worker-client.js';
import { BackgroundScheduler } from './jobs/scheduler.js';
import { LeaderboardService, type PublishResult } from './leaderboard/service.js';
import { shutdown } from './lifecycle.js';
import { createMongoRateLimiter } from './middleware/rate-limit.js';
import { XPService } from './progression/service.js';
import { RealtimeGateway } from './realtime/gateway.js';
import { RetentionService } from './retention/service.js';

async function start(): Promise<void> {
  const config = loadConfig();
  const previewEnabled = config.nodeEnv === 'development' && process.env.ENABLE_LOCAL_DRAFT_PREVIEW === 'true';
  const localDraftPreviewToken = previewEnabled ? process.env.ARENA_DRAFT_PREVIEW_TOKEN : undefined;
  if (previewEnabled && !/^[0-9a-f]{64}$/.test(localDraftPreviewToken ?? '')) {
    throw new Error('Local draft preview requires a random 32-byte hex token.');
  }
  const identity = identityConfig(process.env);
  const limit = requestsPerMinute(process.env.RATE_LIMIT_PER_MINUTE);
  const timeoutMs = evaluatorTimeoutMs(process.env.EVALUATOR_TIMEOUT_MS);
  const mode = evaluatorMode(process.env);
  if (mode !== 'docker') throw new Error('Serving certified challenges requires Docker.');
  const runtimeDigest = evaluatorRuntimeDigest(process.env);
  const workerUrl = evaluatorWorkerUrl(process.env);
  const workerSecret = evaluatorWorkerSecret(process.env);
  const schedule = leaderboardScheduleConfig(process.env);
  const certUrl = certificationUrl(process.env);
  optionalServiceUrl(process.env, 'CENTRAL_ROSTER_URL');
  optionalServiceUrl(process.env, 'MENTORSHIP_REWARD_WEBHOOK_URL');
  const certToken = process.env.CERTIFICATION_AUTH_TOKEN?.trim() || undefined;

  const xpService = new XPService(mongoose.connection);
  const leaderboardService = new LeaderboardService(mongoose.connection, schedule);
  const rateLimiter = createMongoRateLimiter(mongoose.connection);
  const evaluator = new WorkerEvaluator({
    endpoint: workerUrl,
    secret: workerSecret,
    runtimeDigest,
    timeoutMs,
    maxConcurrency: evaluatorMaxConcurrency(process.env),
  });
  const catalog = new ChallengeCatalog(
    mongoose.connection,
    certUrl ? createHttpCertificationProvider(certUrl, certToken) : trustedDraftProvider(evaluator, runtimeDigest),
  );
  const retentionService = new RetentionService(mongoose.connection);

  const gatewayRef: { current?: RealtimeGateway } = {};
  const realtimeProxy: SessionRealtimePublisher = {
    publishSessionEvent(sessionId, eventName, version, payload) {
      gatewayRef.current?.publishSessionEvent(sessionId, eventName, version, payload);
    },
  };

  const onLeaderboardPublished = ({ publicationId, publishedAt, nextUpdateAt }: PublishResult) => {
    gatewayRef.current?.publishLeaderboardUpdated({ publicationId, publishedAt, nextUpdateAt });
  };
  const debuggingService = new DebuggingService(mongoose.connection, evaluator, xpService, {
    realtime: realtimeProxy,
  });

  const app = createApp(
    {
      ...config,
      localDraftPreviewToken,
      identity,
      requestsPerMinute: limit,
      db: mongoose.connection,
      rateLimiter,
      leaderboardSchedule: schedule,
      onLeaderboardPublished,
      realtime: realtimeProxy,
    },
    { catalog, xpService, leaderboardService, debuggingService, retentionService },
  );
  // Register Express on the HTTP server before attaching Socket.IO so Socket.IO intercepts /socket.io cleanly.
  const server = createServer(app);
  gatewayRef.current = new RealtimeGateway(server, mongoose.connection, config.frontendOrigin, identity);

  let stopping = false;
  const stopped = new Promise<void>((resolve) => {
    function requestShutdown(): void {
      stopping = true;
      resolve();
    }
    process.once('SIGINT', requestShutdown);
    process.once('SIGTERM', requestShutdown);
  });

  try {
    await connectDatabase(config.mongoUri);
    await Promise.all([
      catalog.initialize(),
      xpService.initialize(),
      debuggingService.initialize(),
      leaderboardService.initialize(),
      rateLimiter.initialize?.(),
    ]);
    if (stopping) return;
    const scheduler = new BackgroundScheduler(leaderboardService, retentionService, {
      enableRetention: process.env.ENABLE_RETENTION_SCHEDULER === 'true',
      onLeaderboardPublished,
    });
    scheduler.start();
    if (previewEnabled) server.listen(config.port, '127.0.0.1');
    else server.listen(config.port);
    try {
      await once(server, 'listening');
    } catch {
      scheduler.stop();
      throw new Error('HTTP listener failed. Check PORT and whether it is already in use.');
    }
    console.log(`DevCraft Debug Arena API listening on port ${config.port}`);
    await stopped;
    scheduler.stop();
    await shutdown(server, disconnectDatabase, () => (gatewayRef.current ? gatewayRef.current.close() : Promise.resolve()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Server startup failed.');
    process.exitCode = 1;
    await disconnectDatabase().catch(() => {});
  }
}

start();
