import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import mongoose from 'mongoose';
import { ChallengeError } from '../challenges/validation.js';
import { CentralRosterAdapter } from '../integrations/central-roster.js';
import { DojoXPIngestionAdapter, WorkspaceXPIngestionAdapter } from '../integrations/xp-producers.js';
import type { XPProducer } from './models.js';
import { authorize } from '../middleware/identity.js';
import type { XPService } from './service.js';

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
  if (error && typeof error === 'object' && 'code' in error && (error as { code?: number }).code === 11000) {
    res.status(409).json({ error: 'Duplicate XP or milestone event' });
    return;
  }
  if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.StrictModeError) {
    res.status(422).json({ error: 'Invalid XP payload' });
    return;
  }
  if (error instanceof mongoose.mongo.MongoNetworkError || error instanceof mongoose.mongo.MongoServerSelectionError
      || error instanceof mongoose.Error.MongooseServerSelectionError) {
    res.status(503).json({ error: 'Progression storage unavailable' });
    return;
  }
  next(error);
};

export interface ProgressionHooks {
  onXPRecorded?: (affectedAwardedAt?: Date) => Promise<void>;
  onRosterUpdated?: (userId: string) => Promise<void>;
}

function parseLimit(rawLimit: unknown, fallback: number): number {
  if (rawLimit === undefined) return fallback;
  if (typeof rawLimit !== 'string' || !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit)) {
    throw new ChallengeError(400, 'Limit must be an integer between 1 and 100');
  }
  return Number(rawLimit);
}

function producerFromScopes(scopes: string[]): XPProducer | null {
  const hasWs = scopes.includes('xp:workspace');
  const hasDojo = scopes.includes('xp:dojo');
  if (hasWs && !hasDojo) return 'workspace';
  if (hasDojo && !hasWs) return 'dojo';
  if (!hasWs && !hasDojo) return null;
  return null;
}

function allowedProducersFromScopes(scopes: string[]): XPProducer[] {
  const allowed: XPProducer[] = [];
  if (scopes.includes('xp:workspace')) allowed.push('workspace');
  if (scopes.includes('xp:dojo')) allowed.push('dojo');
  return allowed;
}

export function progressionRouters(xpService: XPService, authenticate: RequestHandler, hooks: ProgressionHooks = {}) {
  const learner = express.Router();
  learner.use(authenticate, authorize(['learner', 'curator']), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  learner.get('/progress', route(200, (_req, res) =>
    xpService.getLearnerProgress(res.locals.principal!.subject, new Date(), res.locals.principal!.username)));
  learner.get('/xp', route(200, (req, res) =>
    xpService.getLearnerXPHistory(res.locals.principal!.subject, parseLimit(req.query.limit, 50))));
  learner.get('/badges', route(200, (_req, res) => xpService.getLearnerBadges(res.locals.principal!.subject)));
  learner.use(domainErrors);

  const xpJson = express.json({ limit: '64kb' });
  const workspaceAdapter = new WorkspaceXPIngestionAdapter(xpService, hooks.onXPRecorded);
  const dojoAdapter = new DojoXPIngestionAdapter(xpService, hooks.onXPRecorded);
  const rosterAdapter = new CentralRosterAdapter(xpService, hooks.onRosterUpdated);

  const xpExternal = express.Router();
  xpExternal.use(authenticate, authorize(['service'], ['xp:write']), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  xpExternal.post('/events', xpJson, async (req, res, next) => {
    try {
      const principal = res.locals.principal!;
      const allowed = allowedProducersFromScopes(principal.scopes);
      if (allowed.length === 0) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      const singleProducer = allowed.length === 1 ? allowed[0] : producerFromScopes(principal.scopes) ?? undefined;
      const result = await xpService.recordExternalAward(
        req.body,
        principal.subject,
        singleProducer,
      );
      if (!result.duplicate && hooks.onXPRecorded) {
        await hooks.onXPRecorded(new Date(String(result.event.awardedAt)));
      }
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      next(error);
    }
  });
  xpExternal.post('/workspace/events', authorize(['service'], ['xp:write', 'xp:workspace']), xpJson, async (req, res, next) => {
    try {
      const result = await workspaceAdapter.ingest(req.body, res.locals.principal!.subject);
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      next(error);
    }
  });
  xpExternal.post('/dojo/events', authorize(['service'], ['xp:write', 'xp:dojo']), xpJson, async (req, res, next) => {
    try {
      const result = await dojoAdapter.ingest(req.body, res.locals.principal!.subject);
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      next(error);
    }
  });
  xpExternal.use(domainErrors);

  const admin = express.Router();
  admin.use(authenticate, authorize(['curator']), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  admin.post('/corrections', xpJson, async (req, res, next) => {
    try {
      const result = await xpService.recordCorrection(req.body, res.locals.principal!.subject);
      if (!result.duplicate && hooks.onXPRecorded) {
        await hooks.onXPRecorded(result.affectedAwardedAt);
      }
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      next(error);
    }
  });
  admin.use(domainErrors);

  const internalRoster = express.Router();
  internalRoster.use(authenticate, (req, res, next) => {
    const principal = res.locals.principal!;
    const allowed = principal.access.includes('curator')
      || (principal.access.includes('service') && principal.scopes.includes('roster:write'));
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    next();
  });
  internalRoster.post('/batch', express.json({ limit: '256kb' }), async (req, res, next) => {
    try {
      const result = await rosterAdapter.syncBatch(req.body);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });
  internalRoster.put('/:userId', xpJson, async (req, res, next) => {
    try {
      const result = await xpService.syncRoster(req.params.userId!, req.body);
      if (hooks.onRosterUpdated) {
        await hooks.onRosterUpdated(result.userId);
      }
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });
  internalRoster.use(domainErrors);

  return { learner, xpExternal, admin, internalRoster };
}
