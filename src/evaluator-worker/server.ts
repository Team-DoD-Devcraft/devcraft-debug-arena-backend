import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { resolveDockerImage, DockerEvaluator } from '../evaluator/docker-evaluator.js';
import { evaluatorImage, evaluatorMaxConcurrency, evaluatorRuntimeDigest, evaluatorTimeoutMs, evaluatorWorkerSecret } from '../config/env.js';
import type { CodeEvaluator } from '../evaluator/types.js';
import { infraResult } from '../evaluator/worker-protocol.js';
import {
  parseEvaluationRequest,
  releaseWorkerBodyCapacity,
  tryAcquireWorkerBodyCapacity,
  verifyWorkerRequest,
  WORKER_MAX_BODY_BYTES,
} from '../evaluator/worker-protocol.js';

export const WORKER_BODY_UPLOAD_DEADLINE_MS = 30_000;

interface WorkerHandlerOptions {
  secret: string;
  configuredDigest: string;
  evaluator: CodeEvaluator;
  uploadDeadlineMs?: number;
}

function sendResponse(
  res: import('node:http').ServerResponse,
  statusCode: number,
  headers: Record<string, string> = {},
  body?: string,
): void {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.writeHead(statusCode, headers);
    res.end(body);
  } catch {
    // The client can close the connection between the state check and write.
  }
}

export function createEvaluatorWorkerHandler({
  secret,
  configuredDigest,
  evaluator,
  uploadDeadlineMs = WORKER_BODY_UPLOAD_DEADLINE_MS,
}: WorkerHandlerOptions): (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void> {
  const seenNonces = new Map<string, number>();

  return async function handler(req, res): Promise<void> {
    res.once('error', () => undefined);
    try {
      if (req.method === 'GET' && req.url === '/health') {
        sendResponse(res, 200, { 'Content-Type': 'text/plain' }, 'ok\n');
        return;
      }
      if (req.method !== 'POST' || req.url !== '/evaluate') {
        sendResponse(res, 404);
        return;
      }
      const declared = Number(req.headers['content-length'] ?? '0');
      if (!Number.isFinite(declared) || declared < 2 || declared > WORKER_MAX_BODY_BYTES) {
        sendResponse(res, 413);
        return;
      }
      if (!tryAcquireWorkerBodyCapacity(WORKER_MAX_BODY_BYTES)) {
        sendResponse(res, 503);
        return;
      }

      let deadlineTimer: NodeJS.Timeout | undefined;
      const chunks: Buffer[] = [];
      let size = 0;
      const onRequestError = () => undefined;
      const onRequestAborted = () => {
        if (!req.destroyed) req.destroy();
      };
      try {
        deadlineTimer = setTimeout(() => {
          if (!req.destroyed) req.destroy();
        }, uploadDeadlineMs);
        req.on('error', onRequestError);
        req.once('aborted', onRequestAborted);
        for await (const chunk of req) {
          size += Buffer.byteLength(chunk);
          if (size > WORKER_MAX_BODY_BYTES) {
            sendResponse(res, 413);
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
      } catch {
        if (!req.destroyed) sendResponse(res, 400);
        return;
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        req.off('error', onRequestError);
        req.off('aborted', onRequestAborted);
        releaseWorkerBodyCapacity(WORKER_MAX_BODY_BYTES);
      }

      const body = Buffer.concat(chunks).toString('utf8');
      const timestamp = String(req.headers['x-devcraft-worker-timestamp'] ?? '');
      const nonce = String(req.headers['x-devcraft-worker-nonce'] ?? '');
      const signature = String(req.headers['x-devcraft-worker-signature'] ?? '');
      const now = Date.now();
      for (const [known, seenAt] of seenNonces) if (now - seenAt > 30_000) seenNonces.delete(known);
      if (seenNonces.has(nonce) || !verifyWorkerRequest(secret, timestamp, nonce, body, signature, now)) {
        sendResponse(res, 401);
        return;
      }
      if (seenNonces.size >= 10_000) {
        sendResponse(res, 503);
        return;
      }
      seenNonces.set(nonce, now);
      let request: unknown;
      try {
        request = JSON.parse(body);
      } catch {
        sendResponse(res, 400);
        return;
      }
      const parsed = parseEvaluationRequest(request);
      if (!parsed || parsed.runtimeDigest !== configuredDigest) {
        sendResponse(res, 400);
        return;
      }
      try {
        const result = await evaluator.evaluate(parsed);
        sendResponse(res, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(result));
      } catch {
        sendResponse(res, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(infraResult('Evaluator worker unavailable.')));
      }
    } catch {
      sendResponse(res, 400);
    }
  };
}

async function main(): Promise<void> {
  const secret = evaluatorWorkerSecret(process.env);
  const configuredDigest = evaluatorRuntimeDigest(process.env);
  const image = await resolveDockerImage(evaluatorImage(process.env));
  if (image !== configuredDigest) throw new Error('Configured evaluator runtime digest does not match the worker image.');
  const evaluator = new DockerEvaluator({
    image,
    timeoutMs: evaluatorTimeoutMs(process.env.EVALUATOR_TIMEOUT_MS),
    maxConcurrency: evaluatorMaxConcurrency(process.env),
  });
  const port = Number(process.env.EVALUATOR_WORKER_PORT ?? '5013');
  const bind = process.env.EVALUATOR_WORKER_BIND?.trim() || '127.0.0.1';
  const tlsKey = process.env.EVALUATOR_WORKER_TLS_KEY_FILE?.trim();
  const tlsCert = process.env.EVALUATOR_WORKER_TLS_CERT_FILE?.trim();
  if ((tlsKey && !tlsCert) || (!tlsKey && tlsCert)
      || ((process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') && (!tlsKey || !tlsCert))) {
    throw new Error('Evaluator worker TLS key and certificate are required in deployed environments.');
  }
  const server = tlsKey && tlsCert
    ? createHttpsServer({ key: readFileSync(tlsKey), cert: readFileSync(tlsCert) }, createEvaluatorWorkerHandler({ secret, configuredDigest, evaluator }))
    : createHttpServer(createEvaluatorWorkerHandler({ secret, configuredDigest, evaluator }));

  server.listen(port, bind, () => console.log(`DevCraft evaluator worker listening on ${bind}:${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  void main().catch(error => { console.error(error instanceof Error ? error.message : 'Evaluator worker failed.'); process.exitCode = 1; });
}
