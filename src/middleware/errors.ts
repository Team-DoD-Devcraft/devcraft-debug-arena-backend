import type { ErrorRequestHandler, RequestHandler } from 'express';

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'Route not found' });
};

export const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof Error && 'status' in error && typeof error.status === 'number'
      && Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
    const malformedJson = 'type' in error && error.type === 'entity.parse.failed';
    res.status(error.status).json({ error: malformedJson ? 'Invalid JSON body' : 'Invalid request' });
    return;
  }

  console.error('Unexpected request error', error instanceof Error ? error.name : 'Unknown error');
  res.status(500).json({ error: 'Internal server error' });
};
