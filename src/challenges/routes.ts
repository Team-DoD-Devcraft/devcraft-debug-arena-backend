import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import mongoose from 'mongoose';
import { authorize } from '../middleware/identity.js';
import type { ChallengeCatalog } from './catalog.js';
import { ChallengeError } from './validation.js';

function route(status: number, run: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => { run(req, res).then(result => res.status(status).json(result)).catch(next); };
}

const domainErrors: ErrorRequestHandler = (error, _req, res, next) => {
  let failure: ChallengeError;
  if (error instanceof ChallengeError) failure = error;
  else if (error?.code === 11000 || error instanceof mongoose.Error.VersionError) {
    failure = new ChallengeError(409, 'Challenge identity or version conflict');
  } else if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.StrictModeError) {
    failure = new ChallengeError(422, 'Invalid challenge content');
  } else if (error instanceof mongoose.mongo.MongoNetworkError || error instanceof mongoose.mongo.MongoServerSelectionError
      || error instanceof mongoose.Error.MongooseServerSelectionError || error?.code === 91
      || error?.code === 20 || error?.name === 'MongoNotConnectedError'
      || error instanceof mongoose.Error && /buffering timed out|before initial connection/.test(error.message)) {
    failure = new ChallengeError(503, 'Challenge storage unavailable');
  } else { next(error); return; }
  res.status(failure.status).json({ error: failure.message });
};

export function challengeRouters(catalog: ChallengeCatalog, authenticate: RequestHandler) {
  const learner = express.Router();
  learner.use(authenticate, authorize(['learner', 'curator']));
  learner.get('/', route(200, req => catalog.list(req.query)));
  learner.get('/:slug', route(200, req => catalog.detail(req.params.slug!)));
  learner.use(domainErrors);

  const admin = express.Router();
  const authoringJson = express.json({ limit: '4mb' });
  admin.use(authenticate, authorize(['curator']), (_req, res, next) => {
    res.set('Cache-Control', 'no-store'); next();
  });
  admin.post('/challenges', authoringJson, route(201, (req, res) => catalog.create(req.body, res.locals.principal!.subject)));
  admin.post('/challenges/:slug/revisions', authoringJson, route(201, (req, res) =>
    catalog.clone(req.params.slug!, req.body, res.locals.principal!.subject)));
  admin.get('/revisions/:id', route(200, req => catalog.getRevision(req.params.id!)));
  admin.patch('/revisions/:id', authoringJson, route(200, (req, res) => catalog.edit(req.params.id!, req.body, res.locals.principal!.subject)));
  admin.get('/revisions/:id/tests', route(200, req => catalog.tests(req.params.id!)));
  admin.put('/revisions/:id/tests', authoringJson, route(200, (req, res) =>
    catalog.replaceTests(req.params.id!, req.body, res.locals.principal!.subject)));
  admin.post('/revisions/:id/publish', authoringJson, route(200, (req, res) =>
    catalog.publish(req.params.id!, req.body, res.locals.principal!.subject)));
  admin.post('/revisions/:id/retire', authoringJson, route(200, (req, res) =>
    catalog.retire(req.params.id!, req.body, res.locals.principal!.subject)));
  admin.use(domainErrors);
  return { learner, admin };
}
