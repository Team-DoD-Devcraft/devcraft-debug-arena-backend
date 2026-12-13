import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CodeEvaluator, EvaluationRequest, EvaluationResult } from './types.js';

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_MEMORY_MB = 128;
const MAX_OUTPUT_BYTES = 65536;

function projectRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function workerSpawnArgs(): string[] {
  const isTs = import.meta.url.endsWith('.ts');
  const workerFile = fileURLToPath(new URL(isTs ? './worker.ts' : './worker.js', import.meta.url));
  const root = projectRoot();
  const args = [
    `--max-old-space-size=${MAX_MEMORY_MB}`,
    '--permission',
    `--allow-fs-read=${path.join(root, 'src')}`,
    `--allow-fs-read=${path.join(root, 'dist')}`,
    `--allow-fs-read=${path.join(root, 'node_modules')}`,
    `--allow-fs-read=${path.join(root, 'package.json')}`,
  ];
  if (isTs) {
    // tsx requires a worker thread to transpile TypeScript on the fly in dev/test mode;
    // compiled production runs (dist/evaluator/worker.js) forbid worker threads completely.
    args.push('--allow-worker', '--import', import.meta.resolve('tsx'));
  }
  args.push(workerFile);
  return args;
}

function workerEnv(cwd: string): Record<string, string> {
  const env: Record<string, string> = {
    NODE_NO_WARNINGS: '1',
    TEMP: cwd,
    TMP: cwd,
    TMPDIR: cwd,
    TSX_DISABLE_CACHE: '1',
  };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }
  return env;
}

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly maxConcurrency: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return;
    }
    await new Promise<void>(resolve => this.queue.push(resolve));
    this.active += 1;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export interface SandboxOptions {
  timeoutMs?: number;
  maxConcurrency?: number;
}

export class IsolatedProcessEvaluator implements CodeEvaluator {
  private readonly timeoutMs: number;
  private readonly semaphore: Semaphore;

  constructor(options: SandboxOptions = {}) {
    const requested = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(requested) || requested < 50 || requested > DEFAULT_TIMEOUT_MS) {
      throw new Error(`Evaluator timeout must be between 50 and ${DEFAULT_TIMEOUT_MS} ms.`);
    }
    this.timeoutMs = requested;
    this.semaphore = new Semaphore(options.maxConcurrency ?? 4);
  }

  async evaluate(request: EvaluationRequest): Promise<EvaluationResult> {
    const enqueuedAt = Date.now();
    await this.semaphore.acquire();
    const queueTimeMs = Date.now() - enqueuedAt;
    const effectiveTimeoutMs = Math.min(this.timeoutMs, request.timeoutMs ?? this.timeoutMs);

    let tempDir: string | undefined;
    try {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'dc-arena-eval-'));
      return await this.runInChild(request, tempDir, effectiveTimeoutMs, queueTimeMs);
    } finally {
      this.semaphore.release();
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private runInChild(
    request: EvaluationRequest,
    cwd: string,
    timeoutMs: number,
    queueTimeMs: number,
  ): Promise<EvaluationResult> {
    return new Promise(resolve => {
      const startedAt = Date.now();
      let settled = false;
      let timedOut = false;
      let outputExceeded = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let resultBytes = 0;
      const stderrChunks: Buffer[] = [];
      const resultChunks: Buffer[] = [];

      // Dedicated fd 3 pipe separates trusted worker result from stdout/stderr.
      const child = spawn(process.execPath, workerSpawnArgs(), {
        cwd,
        env: workerEnv(cwd),
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const finish = (result: EvaluationResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve(result);
      };

      const killChild = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      };

      const killTimer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > MAX_OUTPUT_BYTES) {
          outputExceeded = true;
          killChild();
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > MAX_OUTPUT_BYTES) {
          outputExceeded = true;
          killChild();
          return;
        }
        stderrChunks.push(chunk);
      });

      const resultStream = child.stdio[3];
      if (resultStream && 'on' in resultStream) {
        resultStream.on('data', (chunk: Buffer) => {
          resultBytes += chunk.byteLength;
          if (resultBytes > MAX_OUTPUT_BYTES * 2) {
            outputExceeded = true;
            killChild();
            return;
          }
          resultChunks.push(chunk);
        });
      }

      child.on('error', () => {
        finish({
          verdict: 'infra_error',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Evaluator worker failed to start'] },
          executionTimeMs: Date.now() - startedAt,
          queueTimeMs,
          memoryBytes: 0,
        });
      });

      child.on('close', (code, signal) => {
        const elapsed = Math.max(1, Date.now() - startedAt);
        const stderrText = Buffer.concat(stderrChunks).toString('utf8');
        const resultText = Buffer.concat(resultChunks).toString('utf8').trim();

        if (timedOut || outputExceeded) {
          finish({
            verdict: 'failed_resource_limit',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: {
              terminalLogs: [],
              browserLogs: [],
              compilerErrors: [outputExceeded ? 'Output limit exceeded' : 'Execution time limit exceeded'],
            },
            executionTimeMs: elapsed,
            queueTimeMs,
            memoryBytes: 0,
          });
          return;
        }

        if (/heap out of memory|Allocation failed|ERR_WORKER_OUT_OF_MEMORY/i.test(stderrText)
            || (code !== 0 && signal === 'SIGABRT')) {
          finish({
            verdict: 'failed_resource_limit',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Memory limit exceeded'] },
            executionTimeMs: elapsed,
            queueTimeMs,
            memoryBytes: MAX_MEMORY_MB * 1024 * 1024,
          });
          return;
        }

        if (resultText && code === 0) {
          try {
            const parsed = JSON.parse(resultText) as Omit<EvaluationResult, 'queueTimeMs'>;
            finish({ ...parsed, queueTimeMs });
            return;
          } catch {
            // Fall through to infra_error.
          }
        }

        finish({
          verdict: 'infra_error',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Evaluator service unavailable'] },
          executionTimeMs: elapsed,
          queueTimeMs,
          memoryBytes: 0,
        });
      });

      child.stdin?.on('error', () => {});
      child.stdin?.end(
        JSON.stringify({
          starterFiles: request.starterFiles,
          editablePaths: request.editablePaths,
          submittedFiles: request.submittedFiles,
          testCases: request.testCases,
          timeoutMs,
        }),
      );
    });
  }
}
