import { createHmac, timingSafeEqual } from 'node:crypto';
import type { EvaluationRequest, EvaluationResult } from './types.js';

// JSON.stringify can expand control characters several-fold. Keep the transport
// ceiling above the 4 MiB authoring request limit after that escaping.
export const WORKER_MAX_BODY_BYTES = 24 * 1024 * 1024;
export const WORKER_MAX_IN_FLIGHT_BODY_BYTES = WORKER_MAX_BODY_BYTES * 2;
let inFlightBodyBytes = 0;

export function tryAcquireWorkerBodyCapacity(bytes: number): boolean {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || inFlightBodyBytes + bytes > WORKER_MAX_IN_FLIGHT_BODY_BYTES) return false;
  inFlightBodyBytes += bytes;
  return true;
}

export function releaseWorkerBodyCapacity(bytes: number): void {
  if (Number.isSafeInteger(bytes) && bytes > 0) inFlightBodyBytes = Math.max(0, inFlightBodyBytes - bytes);
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DIFFICULTIES = new Set(['Beginner', 'Intermediate', 'Advanced']);
const REQUEST_KEYS = new Set([
  'sessionId', 'attemptId', 'challengeSlug', 'revisionId', 'difficulty',
  'runtimeDigest', 'starterFiles', 'editablePaths', 'submittedFiles', 'testCases', 'timeoutMs',
]);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function files(value: unknown): value is Array<{ path: string; content: string }> {
  return Array.isArray(value) && value.length <= 128 && value.every(file =>
    record(file) && Object.keys(file).every(key => key === 'path' || key === 'content')
      && boundedString(file.path, 256) && file.path.length > 0
      && typeof file.content === 'string' && file.content.length <= 256 * 1024,
  );
}

function testCases(value: unknown): value is Array<{ testId: string; description: string; testScript: string }> {
  return Array.isArray(value) && value.length > 0 && value.length <= 64 && value.every(test =>
    record(test) && Object.keys(test).every(key => key === 'testId' || key === 'description' || key === 'testScript')
      && boundedString(test.testId, 128) && boundedString(test.description, 1024)
      && boundedString(test.testScript, 256 * 1024),
  );
}

export function parseEvaluationRequest(value: unknown): EvaluationRequest | null {
  if (!record(value) || Object.keys(value).some(key => !REQUEST_KEYS.has(key))) return null;
  if (!boundedString(value.sessionId, 256) || !boundedString(value.attemptId, 256)
      || !boundedString(value.challengeSlug, 256) || !boundedString(value.revisionId, 256)
      || typeof value.runtimeDigest !== 'string' || !DIGEST.test(value.runtimeDigest)
      || !files(value.starterFiles) || !files(value.submittedFiles)
      || !Array.isArray(value.editablePaths) || value.editablePaths.length > 128
      || !value.editablePaths.every(path => boundedString(path, 256))
      || !testCases(value.testCases)) return null;
  if (value.difficulty !== undefined && (typeof value.difficulty !== 'string' || !DIFFICULTIES.has(value.difficulty))) return null;
  if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== 'number'
      || !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 50 || value.timeoutMs > 3000)) return null;
  return value as unknown as EvaluationRequest;
}

export function isEvaluationResult(value: unknown): value is EvaluationResult {
  if (!record(value) || !['passed', 'failed_assertion', 'failed_compile', 'failed_resource_limit', 'infra_error'].includes(String(value.verdict))) return false;
  const failedTests = value.failedTests;
  const diagnostics = value.diagnostics;
  const passedTests = value.passedTests;
  const totalTests = value.totalTests;
  const executionTimeMs = value.executionTimeMs;
  const queueTimeMs = value.queueTimeMs;
  const memoryBytes = value.memoryBytes;
  if (typeof passedTests !== 'number' || typeof totalTests !== 'number'
      || typeof executionTimeMs !== 'number' || typeof queueTimeMs !== 'number' || typeof memoryBytes !== 'number'
      || !record(diagnostics) || !Array.isArray(failedTests)) return false;
  return Number.isSafeInteger(passedTests) && passedTests >= 0
    && Number.isSafeInteger(totalTests) && totalTests >= 0
    && failedTests.length <= 64
    && failedTests.every(test => record(test) && boundedString(test.testId, 128)
      && typeof test.description === 'string' && test.description.length <= 1024
      && typeof test.message === 'string' && test.message.length <= 4096)
    && ['terminalLogs', 'browserLogs', 'compilerErrors'].every(key => Array.isArray(diagnostics[key])
      && diagnostics[key].length <= 32 && diagnostics[key].every((line: unknown) => typeof line === 'string' && line.length <= 4096))
    && Number.isSafeInteger(executionTimeMs) && executionTimeMs >= 0
    && Number.isSafeInteger(queueTimeMs) && queueTimeMs >= 0
    && Number.isSafeInteger(memoryBytes) && memoryBytes >= 0;
}

export function signWorkerRequest(secret: string, timestamp: string, nonce: string, body: string): string {
  return createHmac('sha256', secret).update(timestamp).update('.').update(nonce).update('.').update(body).digest('hex');
}

export function verifyWorkerRequest(secret: string, timestamp: string, nonce: string, body: string, signature: string, now = Date.now()): boolean {
  if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 30_000
      || !/^[0-9a-f-]{16,128}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = Buffer.from(signWorkerRequest(secret, timestamp, nonce, body), 'hex');
  const supplied = Buffer.from(signature, 'hex');
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function infraResult(message: string, queueTimeMs = 0): EvaluationResult {
  return {
    verdict: 'infra_error', passedTests: 0, totalTests: 0, failedTests: [],
    diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: [message] },
    executionTimeMs: 0, queueTimeMs, memoryBytes: 0,
  };
}
