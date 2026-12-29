import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { resolveDockerImage, DockerEvaluator } from '../evaluator/docker-evaluator.js';
import { evaluatorImage, evaluatorMaxConcurrency, evaluatorRuntimeDigest, evaluatorTimeoutMs, evaluatorWorkerSecret } from '../config/env.js';
import { infraResult } from '../evaluator/worker-protocol.js';
import {
  parseEvaluationRequest,
  releaseWorkerBodyCapacity,
  tryAcquireWorkerBodyCapacity,
  verifyWorkerRequest,
  WORKER_MAX_BODY_BYTES,
} from '../evaluator/worker-protocol.js';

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
    ? createHttpsServer({ key: readFileSync(tlsKey), cert: readFileSync(tlsCert) }, handler)
    : createHttpServer(handler);
  const seenNonces = new Map<string, number>();

  async function handler(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok\n'); return; }
    if (req.method !== 'POST' || req.url !== '/evaluate') { res.writeHead(404).end(); return; }
    const declared = Number(req.headers['content-length'] ?? '0');
    if (!Number.isFinite(declared) || declared < 2 || declared > WORKER_MAX_BODY_BYTES) { res.writeHead(413).end(); return; }
    if (!tryAcquireWorkerBodyCapacity(WORKER_MAX_BODY_BYTES)) { res.writeHead(503).end(); return; }
    let released = false;
    const releaseBodyCapacity = () => {
      if (!released) {
        released = true;
        releaseWorkerBodyCapacity(WORKER_MAX_BODY_BYTES);
      }
    };
    req.once('aborted', releaseBodyCapacity);
    req.once('error', releaseBodyCapacity);
    res.once('close', releaseBodyCapacity);
    req.setTimeout(30_000, () => { releaseBodyCapacity(); req.destroy(); });
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk);
        if (size > WORKER_MAX_BODY_BYTES) { res.writeHead(413).end(); return; }
        chunks.push(Buffer.from(chunk));
      }
    } finally {
      req.setTimeout(0);
      releaseBodyCapacity();
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const timestamp = String(req.headers['x-devcraft-worker-timestamp'] ?? '');
    const nonce = String(req.headers['x-devcraft-worker-nonce'] ?? '');
    const signature = String(req.headers['x-devcraft-worker-signature'] ?? '');
    const now = Date.now();
    for (const [known, seenAt] of seenNonces) if (now - seenAt > 30_000) seenNonces.delete(known);
    if (seenNonces.has(nonce) || !verifyWorkerRequest(secret, timestamp, nonce, body, signature, now)) { res.writeHead(401).end(); return; }
    if (seenNonces.size >= 10_000) { res.writeHead(503).end(); return; }
    seenNonces.set(nonce, now);
    let request: unknown;
    try { request = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
    const parsed = parseEvaluationRequest(request);
    if (!parsed || parsed.runtimeDigest !== configuredDigest) { res.writeHead(400).end(); return; }
    try {
      const result = await evaluator.evaluate(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(result));
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(infraResult('Evaluator worker unavailable.')));
    }
  }

  server.listen(port, bind, () => console.log(`DevCraft evaluator worker listening on ${bind}:${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

void main().catch(error => { console.error(error instanceof Error ? error.message : 'Evaluator worker failed.'); process.exitCode = 1; });
