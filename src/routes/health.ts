import { Router } from 'express';
export function healthRouter(mongo: () => Promise<unknown>, redis: () => Promise<unknown>) {
  const router = Router();
  router.get('/', (_req, res) => {
    res.json({ status: 'ok' });
  });
  router.get('/ready', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await Promise.all([mongo(), redis()]);
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  return router;
}
