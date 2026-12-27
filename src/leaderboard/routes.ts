import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import mongoose from 'mongoose';
import { ChallengeError } from '../challenges/validation.js';
import { MentorshipRewardAdapter } from '../integrations/mentorship-rewards.js';
import { authorize } from '../middleware/identity.js';
import { LEADERBOARD_PERIODS, type LeaderboardPeriod, type LeaderboardService, type PublishResult } from './service.js';

function route(status: number, run: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    run(req, res).then(result => res.status(status).json(result)).catch(next);
  };
}

const domainErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof ChallengeError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof mongoose.mongo.MongoNetworkError || error instanceof mongoose.mongo.MongoServerSelectionError
      || error instanceof mongoose.Error.MongooseServerSelectionError) {
    res.status(503).json({ error: 'Leaderboard storage unavailable' });
    return;
  }
  next(error);
};

export function leaderboardRouters(
  service: LeaderboardService,
  authenticate: RequestHandler,
  options: { allowUnscheduledRebuild?: boolean; onPublished?: (result: PublishResult) => void } = {},
) {
  const publicRouter = express.Router();
  publicRouter.use(authenticate, authorize(['learner', 'curator', 'service']), (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  publicRouter.get('/schedule', route(200, () => service.getScheduleStatus()));

  publicRouter.get('/weekly/snapshots/:weekKey', route(200, req => {
    const rawVersion = req.query.version;
    let version: number | undefined;
    if (rawVersion !== undefined) {
      if (typeof rawVersion !== 'string' || !/^[1-9]\d*$/.test(rawVersion)) {
        throw new ChallengeError(400, 'Invalid snapshot version');
      }
      version = Number(rawVersion);
    }
    return service.getWeeklySnapshot(req.params.weekKey!, version);
  }));

  publicRouter.get('/:period', route(200, (req, res) => {
    const period = req.params.period as LeaderboardPeriod;
    if (!LEADERBOARD_PERIODS.includes(period)) {
      throw new ChallengeError(400, 'Unsupported leaderboard period');
    }
    const rawLimit = req.query.limit;
    let limit = 100;
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit)) {
        throw new ChallengeError(400, 'Leaderboard limit must be between 1 and 100');
      }
      limit = Number(rawLimit);
    }
    const rawOffset = req.query.offset;
    let offset = 0;
    if (rawOffset !== undefined) {
      if (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset)) {
        throw new ChallengeError(400, 'Leaderboard offset must be a non-negative integer');
      }
      offset = Number(rawOffset);
    }
    const viewer = res.locals.principal!.access.includes('learner') ? res.locals.principal!.subject : undefined;
    return service.getLeaderboard(period, viewer, limit, new Date(), offset);
  }));

  publicRouter.use(domainErrors);

  const internalJson = express.json({ limit: '16kb' });
  const internalRouter = express.Router();
  internalRouter.use(authenticate, (_req, res, next) => {
    const principal = res.locals.principal!;
    const allowed = principal.access.includes('curator')
      || (principal.access.includes('service') && principal.scopes.includes('leaderboard:write'));
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    next();
  });

  internalRouter.post('/weekly/:weekKey/finalize', internalJson, route(200, req => {
    const force = req.body && typeof req.body === 'object' && (req.body as { force?: unknown }).force === true;
    return service.finalizeWeeklySnapshot(req.params.weekKey!, new Date(), force);
  }));

  internalRouter.post('/rebuild', internalJson, route(200, req => {
    const force = options.allowUnscheduledRebuild === true
      || Boolean(req.body && typeof req.body === 'object' && (req.body as { force?: unknown }).force === true);
    return service.rebuild(new Date(), force, options.onPublished);
  }));

  internalRouter.use(domainErrors);

  const mentorshipAdapter = new MentorshipRewardAdapter(service);
  const mentorshipRouter = express.Router();
  mentorshipRouter.use(authenticate, (_req, res, next) => {
    const principal = res.locals.principal!;
    const allowed = principal.access.includes('curator')
      || (principal.access.includes('service')
        && (principal.scopes.includes('rewards:read')
          || principal.scopes.includes('leaderboard:read')
          || principal.scopes.includes('leaderboard:write')));
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    next();
  });
  mentorshipRouter.get('/weekly-rewards/:weekKey', route(200, req => {
    const rawVersion = req.query.version;
    let version: number | undefined;
    if (rawVersion !== undefined) {
      if (typeof rawVersion !== 'string' || !/^[1-9]\d*$/.test(rawVersion)) {
        throw new ChallengeError(400, 'Invalid snapshot version');
      }
      version = Number(rawVersion);
    }
    return mentorshipAdapter.getWeeklyEntitlements(req.params.weekKey!, { version, requireFinalized: version === undefined });
  }));
  mentorshipRouter.use(domainErrors);

  return { publicRouter, internalRouter, mentorshipRouter };
}
