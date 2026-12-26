import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import mongoose from 'mongoose';
import { ChallengeError } from '../challenges/validation.js';
import { authorize } from '../middleware/identity.js';
import type { DebuggingService } from './service.js';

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
    res.status(409).json({ error: 'Active session or duplicate attempt conflict' });
    return;
  }
  if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.StrictModeError) {
    res.status(422).json({ error: 'Invalid arena session payload' });
    return;
  }
  if (error instanceof mongoose.mongo.MongoNetworkError || error instanceof mongoose.mongo.MongoServerSelectionError
      || error instanceof mongoose.Error.MongooseServerSelectionError) {
    res.status(503).json({ error: 'Arena session storage unavailable' });
    return;
  }
  next(error);
};

export function arenaSessionRouter(service: DebuggingService, authenticate: RequestHandler) {
  const router = express.Router();
  const submissionJson = express.json({ limit: '512kb' });

  router.use(authenticate, authorize(['learner', 'curator']), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/', submissionJson, route(201, (req, res) =>
    service.startSession(res.locals.principal!.subject, req.body, res.locals.principal!.username)));

  router.get('/reward-states', route(200, (_req, res) =>
    service.getRewardStates(res.locals.principal!.subject)));

  router.get('/', route(200, (req, res) => {
    const rawLimit = req.query.limit;
    if (rawLimit !== undefined && (typeof rawLimit !== 'string' || !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit))) {
      throw new ChallengeError(400, 'Limit must be an integer between 1 and 100');
    }
    const limit = rawLimit ? Number(rawLimit) : 20;
    return service.listUserSessions(res.locals.principal!.subject, limit);
  }));

  router.get('/active', route(200, (_req, res) =>
    service.getActiveSession(res.locals.principal!.subject)));

  router.get('/:sessionId', route(200, (req, res) =>
    service.getSession(res.locals.principal!.subject, req.params.sessionId!)));

  router.post('/:sessionId/attempts', submissionJson, async (req, res, next) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key') ?? undefined;
      const result = await service.submitAttempt(
        res.locals.principal!.subject,
        req.params.sessionId!,
        req.body,
        idempotencyKey,
      );
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/:sessionId/surrender', route(200, (req, res) =>
    service.surrenderSession(res.locals.principal!.subject, req.params.sessionId!)));

  router.use(domainErrors);
  return router;
}
