import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import mongoose from 'mongoose';
import { ChallengeError } from '../challenges/validation.js';
import type { RetentionService } from './service.js';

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
    res.status(503).json({ error: 'Retention storage unavailable' });
    return;
  }
  next(error);
};

export interface RetentionHooks {
  onLearnerErased?: (userId: string) => Promise<void>;
}

export function retentionRouter(
  service: RetentionService,
  authenticate: RequestHandler,
  hooks: RetentionHooks = {},
) {
  const internalJson = express.json({ limit: '16kb' });
  const router = express.Router();
  router.use(authenticate, (_req, res, next) => {
    const principal = res.locals.principal!;
    const allowed = principal.access.includes('curator')
      || (principal.access.includes('service') && principal.scopes.includes('privacy:write'));
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/privacy/erase/:userId', internalJson, async (req, res, next) => {
    try {
      const reason = req.body && typeof req.body === 'object' && typeof (req.body as { reason?: unknown }).reason === 'string'
        ? (req.body as { reason: string }).reason
        : undefined;
      const result = await service.eraseLearner(req.params.userId!, reason);
      if (hooks.onLearnerErased) {
        await hooks.onLearnerErased(req.params.userId!);
      }
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/privacy/reapply-erasures', route(200, () => service.reapplyErasures()));
  router.post('/retention/run', route(200, () => service.runRetentionPass()));

  router.use(domainErrors);
  return router;
}
