import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { WorkerEvaluator } from '../src/evaluator/worker-client.ts';
import { createEvaluatorWorkerHandler } from '../src/evaluator-worker/server.ts';
import { checkEvaluatorWorkerHealth, evaluatorWorkerHealthProbeOptions } from '../src/evaluator-worker/healthcheck.ts';
import {
  parseEvaluationRequest,
  releaseWorkerBodyCapacity,
  signWorkerRequest,
  tryAcquireWorkerBodyCapacity,
  verifyWorkerRequest,
  WORKER_MAX_BODY_BYTES,
  WORKER_MAX_IN_FLIGHT_BODY_BYTES,
} from '../src/evaluator/worker-protocol.ts';
import { evaluatorMaxConcurrency, evaluatorRuntimeDigest, evaluatorWorkerUrl } from '../src/config/env.ts';

const secret = 'worker-test-secret-that-is-at-least-32-characters';
const digest = 'sha256:' + 'a'.repeat(64);
const request = {
  sessionId: 's', attemptId: 'a', challengeSlug: 'c', revisionId: 'r', runtimeDigest: digest,
  starterFiles: [{ path: 'index.js', content: 'export const value = 1;' }],
  editablePaths: ['index.js'], submittedFiles: [{ path: 'index.js', content: 'export const value = 2;' }],
  testCases: [{ testId: 't', description: 'test', testScript: 'test("t", () => expect(observe()).toBe(2));' }],
};
const result = {
  verdict: 'passed', passedTests: 1, totalTests: 1, failedTests: [],
  diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: [] },
  executionTimeMs: 1, queueTimeMs: 0, memoryBytes: 0,
};

async function startServer(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

async function stopServer(server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.closeIdleConnections?.();
  server.close();
  await closed;
}

async function startHttpsServer(handler, key, cert) {
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

function postBody(port, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: '/evaluate', headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

function signedHeaders(body) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();
  return {
    'Content-Length': Buffer.byteLength(body),
    'X-DevCraft-Worker-Timestamp': timestamp,
    'X-DevCraft-Worker-Nonce': nonce,
    'X-DevCraft-Worker-Signature': signWorkerRequest(secret, timestamp, nonce, body),
  };
}

async function assertCapacityRecovered() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (tryAcquireWorkerBodyCapacity(WORKER_MAX_IN_FLIGHT_BODY_BYTES)) {
      releaseWorkerBodyCapacity(WORKER_MAX_IN_FLIGHT_BODY_BYTES);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('worker body admission capacity was not released');
}

test('worker protocol authenticates exact bodies and rejects replay-window violations', () => {
  const timestamp = String(Date.now());
  const nonce = '0123456789abcdef';
  const body = JSON.stringify(request);
  const signature = signWorkerRequest(secret, timestamp, nonce, body);
  assert.equal(verifyWorkerRequest(secret, timestamp, nonce, body, signature), true);
  assert.equal(verifyWorkerRequest(secret, timestamp, nonce, body + 'x', signature), false);
  assert.equal(verifyWorkerRequest(secret, String(Date.now() - 60_000), nonce, body, signature), false);
});

test('worker deployment configuration requires a pinned runtime and private endpoint', () => {
  assert.equal(evaluatorRuntimeDigest({ EVALUATOR_RUNTIME_DIGEST: digest }), digest);
  assert.equal(evaluatorWorkerUrl({ NODE_ENV: 'development', EVALUATOR_WORKER_URL: 'http://127.0.0.1:5013/evaluate' }).pathname, '/evaluate');
  assert.throws(() => evaluatorWorkerUrl({ NODE_ENV: 'production', EVALUATOR_WORKER_URL: 'https://worker.example/evaluate?pool=arena' }));
  assert.equal(evaluatorMaxConcurrency({ EVALUATOR_MAX_CONCURRENCY: '2' }), 2);
  assert.throws(() => evaluatorRuntimeDigest({ EVALUATOR_RUNTIME_DIGEST: 'latest' }));
  assert.throws(() => evaluatorWorkerUrl({ NODE_ENV: 'production', EVALUATOR_WORKER_URL: 'http://127.0.0.1:5013/evaluate' }));
  assert.throws(() => evaluatorWorkerUrl({ NODE_ENV: 'production', EVALUATOR_WORKER_URL: 'https://worker.example/evaluate?' }));
  assert.throws(() => evaluatorMaxConcurrency({ EVALUATOR_MAX_CONCURRENCY: '17' }));
});

test('worker body admission bounds aggregate unauthenticated buffering and releases capacity', () => {
  assert.equal(WORKER_MAX_IN_FLIGHT_BODY_BYTES, WORKER_MAX_BODY_BYTES * 2);
  assert.equal(tryAcquireWorkerBodyCapacity(WORKER_MAX_BODY_BYTES), true);
  assert.equal(tryAcquireWorkerBodyCapacity(WORKER_MAX_BODY_BYTES), true);
  assert.equal(tryAcquireWorkerBodyCapacity(WORKER_MAX_BODY_BYTES), false);
  releaseWorkerBodyCapacity(WORKER_MAX_BODY_BYTES);
  assert.equal(tryAcquireWorkerBodyCapacity(WORKER_MAX_BODY_BYTES), true);
  releaseWorkerBodyCapacity(WORKER_MAX_BODY_BYTES * 2);
  releaseWorkerBodyCapacity(WORKER_MAX_BODY_BYTES);
  assert.equal(tryAcquireWorkerBodyCapacity(WORKER_MAX_IN_FLIGHT_BODY_BYTES), true);
  releaseWorkerBodyCapacity(WORKER_MAX_IN_FLIGHT_BODY_BYTES);
});

test('worker successfully uploads a body and releases admission capacity', async () => {
  const evaluator = { evaluate: async received => {
    assert.deepEqual(received, request);
    return result;
  } };
  const serverInfo = await startServer(createEvaluatorWorkerHandler({ secret, configuredDigest: digest, evaluator }));
  try {
    const body = JSON.stringify(request);
    const response = await postBody(serverInfo.port, body, signedHeaders(body));
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body), result);
    await assertCapacityRecovered();
  } finally {
    await stopServer(serverInfo.server);
  }
});

test('worker handles client disconnects during upload without an unhandled rejection', async () => {
  const serverInfo = await startServer(createEvaluatorWorkerHandler({
    secret, configuredDigest: digest, evaluator: { evaluate: async () => result }, uploadDeadlineMs: 1_000,
  }));
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    await new Promise(resolve => {
      const req = http.request({ hostname: '127.0.0.1', port: serverInfo.port, method: 'POST', path: '/evaluate', headers: { 'Content-Length': 100 } });
      req.once('error', () => undefined);
      req.once('close', resolve);
      req.write('partial');
      setTimeout(() => req.destroy(), 10);
    });
    await assertCapacityRecovered();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(unhandled, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await stopServer(serverInfo.server);
  }
});

test('worker catches request stream failures and releases capacity exactly once', async () => {
  class FailingRequest extends Readable {
    _read() { this.destroy(new Error('fixture stream failure')); }
  }
  const req = new FailingRequest();
  req.method = 'POST';
  req.url = '/evaluate';
  req.headers = { 'content-length': '2' };
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() { return this; },
    end() { this.writableEnded = true; return this; },
  });
  const handler = createEvaluatorWorkerHandler({ secret, configuredDigest: digest, evaluator: { evaluate: async () => result } });
  await handler(req, res);
  await assertCapacityRecovered();
});

test('worker upload deadline is absolute even when small chunks keep arriving', async () => {
  const serverInfo = await startServer(createEvaluatorWorkerHandler({
    secret, configuredDigest: digest, evaluator: { evaluate: async () => result }, uploadDeadlineMs: 45,
  }));
  const started = Date.now();
  try {
    await new Promise(resolve => {
      const req = http.request({ hostname: '127.0.0.1', port: serverInfo.port, method: 'POST', path: '/evaluate', headers: { 'Content-Length': 100 } });
      req.once('error', () => undefined);
      req.once('close', resolve);
      req.write('x');
      const interval = setInterval(() => req.write('x'), 5);
      req.once('close', () => clearInterval(interval));
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 30 && elapsed < 250, `upload ended after ${elapsed}ms`);
    await assertCapacityRecovered();
  } finally {
    await stopServer(serverInfo.server);
  }
});

test('health probe preserves HTTP and verifies HTTPS with an explicit private CA', async t => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'devcraft-worker-tls-'));
  const openssl = process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl';
  if (!existsSync(openssl) && process.platform === 'win32') {
    rmSync(fixtureRoot, { recursive: true, force: true });
    t.skip('openssl is not installed');
    return;
  }
  const run = args => execFileSync(openssl, args, { cwd: fixtureRoot, stdio: 'ignore' });
  try {
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca-key.pem', '-out', 'ca.pem', '-subj', '/CN=DevCraft Test CA', '-days', '1']);
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'worker-key.pem', '-out', 'worker.csr', '-subj', '/CN=worker.test']);
    writeFileSync(join(fixtureRoot, 'worker.ext'), 'subjectAltName=DNS:worker.test\nbasicConstraints=CA:FALSE\n');
    run(['x509', '-req', '-in', 'worker.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem', '-CAcreateserial', '-out', 'worker.pem', '-days', '1', '-extfile', 'worker.ext']);
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'wrong-key.pem', '-out', 'wrong-ca.pem', '-subj', '/CN=Wrong CA', '-days', '1']);

    const httpInfo = await startServer((req, res) => res.writeHead(200).end('ok'));
    try {
      assert.equal(await checkEvaluatorWorkerHealth({ EVALUATOR_WORKER_PORT: String(httpInfo.port) }), true);
      assert.equal(evaluatorWorkerHealthProbeOptions({ EVALUATOR_WORKER_PORT: String(httpInfo.port) }).options.servername, undefined);
    } finally {
      await stopServer(httpInfo.server);
    }

    const httpsInfo = await startHttpsServer(
      createEvaluatorWorkerHandler({ secret, configuredDigest: digest, evaluator: { evaluate: async () => result } }),
      join(fixtureRoot, 'worker-key.pem'), join(fixtureRoot, 'worker.pem'),
    );
    try {
      const baseEnv = {
        EVALUATOR_WORKER_PORT: String(httpsInfo.port),
        EVALUATOR_WORKER_TLS_CERT_FILE: join(fixtureRoot, 'worker.pem'),
        EVALUATOR_WORKER_TLS_SERVER_NAME: 'worker.test',
      };
      assert.equal(await checkEvaluatorWorkerHealth({ ...baseEnv, EVALUATOR_WORKER_TLS_CA_FILE: join(fixtureRoot, 'ca.pem') }), true);
      assert.equal(await checkEvaluatorWorkerHealth({ ...baseEnv, EVALUATOR_WORKER_TLS_CA_FILE: join(fixtureRoot, 'wrong-ca.pem') }), false);
      assert.equal(await checkEvaluatorWorkerHealth(baseEnv), false);
    } finally {
      await stopServer(httpsInfo.server);
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('worker client rejects invalid requests before crossing the boundary', async () => {
  let calls = 0;
  const evaluator = new WorkerEvaluator({
    endpoint: new URL('http://127.0.0.1:5013/evaluate'), secret, runtimeDigest: digest,
    fetchImpl: async () => { calls += 1; return Response.json(result); },
  });
  const invalid = { ...request, runtimeDigest: 'sha256:' + 'b'.repeat(64), extra: 'not allowed' };
  const response = await evaluator.evaluate(invalid);
  assert.equal(response.verdict, 'infra_error');
  assert.equal(calls, 0);
  assert.equal(parseEvaluationRequest(invalid), null);
  assert.equal(parseEvaluationRequest({ ...request, testCases: [{ ...request.testCases[0], description: 'x'.repeat(1024) }] })?.testCases[0].description.length, 1024);
  assert.equal(parseEvaluationRequest({ ...request, testCases: [{ ...request.testCases[0], description: 'x'.repeat(1025) }] }), null);
  assert.equal(WORKER_MAX_BODY_BYTES, 24 * 1024 * 1024);
});

test('worker client fails closed when the worker is unavailable or returns malformed data', async () => {
  const unavailable = new WorkerEvaluator({
    endpoint: new URL('http://127.0.0.1:5013/evaluate'), secret, runtimeDigest: digest,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal((await unavailable.evaluate(request)).verdict, 'infra_error');

  const malformed = new WorkerEvaluator({
    endpoint: new URL('http://127.0.0.1:5013/evaluate'), secret, runtimeDigest: digest,
    fetchImpl: async () => Response.json({ verdict: 'passed' }),
  });
  assert.equal((await malformed.evaluate(request)).verdict, 'infra_error');
});

test('worker client applies a deadline and bounds in-flight requests', async () => {
  const timeoutEvaluator = new WorkerEvaluator({
    endpoint: new URL('http://127.0.0.1:5013/evaluate'), secret, runtimeDigest: digest, timeoutMs: 50,
    fetchImpl: async (_url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
      void resolve;
    }),
  });
  assert.equal((await timeoutEvaluator.evaluate(request)).verdict, 'infra_error');

  let active = 0;
  let peak = 0;
  const bounded = new WorkerEvaluator({
    endpoint: new URL('http://127.0.0.1:5013/evaluate'), secret, runtimeDigest: digest, maxConcurrency: 2,
    fetchImpl: async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active -= 1;
      return Response.json(result);
    },
  });
  await Promise.all(Array.from({ length: 6 }, () => bounded.evaluate(request)));
  assert.equal(peak, 2);
});
