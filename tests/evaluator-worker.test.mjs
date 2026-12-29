import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkerEvaluator } from '../src/evaluator/worker-client.ts';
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
