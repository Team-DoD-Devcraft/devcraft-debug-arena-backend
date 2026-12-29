import type { CodeEvaluator, EvaluationRequest, EvaluationResult } from './types.js';
import { infraResult, isEvaluationResult, parseEvaluationRequest, signWorkerRequest } from './worker-protocol.js';

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.max) { this.active += 1; return; }
    await new Promise<void>(resolve => this.queue.push(resolve));
    this.active += 1;
  }
  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.queue.shift()?.();
  }
}

export interface WorkerEvaluatorOptions {
  endpoint: URL;
  secret: string;
  runtimeDigest: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  fetchImpl?: typeof fetch;
}

export class WorkerEvaluator implements CodeEvaluator {
  private readonly endpoint: URL;
  private readonly secret: string;
  private readonly runtimeDigest: string;
  private readonly timeoutMs: number;
  private readonly semaphore: Semaphore;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WorkerEvaluatorOptions) {
    if (options.secret.length < 32) throw new Error('Evaluator worker secret must contain at least 32 characters.');
    if (!/^sha256:[0-9a-f]{64}$/.test(options.runtimeDigest)) throw new Error('Evaluator runtime digest must be a sha256 digest.');
    this.endpoint = new URL(options.endpoint);
    this.secret = options.secret;
    this.runtimeDigest = options.runtimeDigest;
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.semaphore = new Semaphore(options.maxConcurrency ?? 4);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async evaluate(request: EvaluationRequest): Promise<EvaluationResult> {
    const enqueuedAt = Date.now();
    await this.semaphore.acquire();
    const queueTimeMs = Date.now() - enqueuedAt;
    try {
      const parsed = parseEvaluationRequest(request);
      if (!parsed || parsed.runtimeDigest !== this.runtimeDigest) return infraResult('Evaluator request rejected.', queueTimeMs);
      const body = JSON.stringify(parsed);
      const timestamp = String(Date.now());
      const nonce = randomUUID();
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DevCraft-Worker-Timestamp': timestamp,
          'X-DevCraft-Worker-Nonce': nonce,
          'X-DevCraft-Worker-Signature': signWorkerRequest(this.secret, timestamp, nonce, body),
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs + 2_000),
      });
      if (!response.ok) return infraResult('Evaluator worker unavailable.', queueTimeMs);
      const result = await response.json().catch(() => null);
      return isEvaluationResult(result) ? result : infraResult('Evaluator worker returned an invalid result.', queueTimeMs);
    } catch {
      return infraResult('Evaluator worker unavailable.', queueTimeMs);
    } finally {
      this.semaphore.release();
    }
  }
}
import { randomUUID } from 'node:crypto';
