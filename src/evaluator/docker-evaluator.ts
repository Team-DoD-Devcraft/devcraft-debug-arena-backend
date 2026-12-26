import { promisify } from 'node:util';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import type { CompiledTestCase } from './judge-worker.js';
import type { CodeEvaluator, EvaluationRequest, EvaluationResult } from './types.js';

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_IMAGE = 'devcraft-arena-evaluator:latest';
const MAX_OUTPUT_BYTES = 65_536;
const CONTAINER_MEMORY_BYTES = 128 * 1024 * 1024;
const MAX_DIAGNOSTIC_LINES = 32;

export interface ContainerSpawnSpec {
  command: string;
  args: string[];
  containerName: string;
}

export type ContainerSpawner = (spec: ContainerSpawnSpec) => ChildProcessWithoutNullStreams;
export type ContainerRemover = (containerName: string) => Promise<void>;

export interface DockerEvaluatorOptions {
  image?: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  spawner?: ContainerSpawner;
  remover?: ContainerRemover;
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

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function transpileFile(filePath: string, source: string): { code?: string; errors: string[] } {
  if (filePath.endsWith('.json')) {
    try {
      JSON.parse(source);
      return { code: `module.exports = ${source};`, errors: [] };
    } catch (err) {
      return { errors: [`${filePath}: Invalid JSON - ${err instanceof Error ? err.message : 'parse error'}`] };
    }
  }
  if (filePath.endsWith('.css')) {
    return { code: `module.exports = ${JSON.stringify(source)};`, errors: [] };
  }
  const result = ts.transpileModule(source, {
    fileName: filePath,
    reportDiagnostics: true,
    compilerOptions: {
      allowJs: true,
      checkJs: false,
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const errors = (result.diagnostics ?? [])
    .filter(diag => diag.category === ts.DiagnosticCategory.Error)
    .map(diag => `${filePath}: ${ts.flattenDiagnosticMessageText(diag.messageText, ' ')}`);
  if (errors.length) return { errors };
  return { code: result.outputText, errors: [] };
}

export async function resolveDockerImage(image: string): Promise<string> {
  const { stdout } = await promisify(execFile)('docker', ['image', 'inspect', '--format', '{{.Id}}', '--', image],
    { timeout: 5000, windowsHide: true, maxBuffer: 4096 });
  const id = stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('Invalid Docker image identity');
  return id;
}

export function buildDockerRunArgs(image: string, containerName: string): string[] {
  return [
    'run',
    '--pull=never',
    '--rm',
    '-i',
    '--init',
    '--name',
    containerName,
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user=65534:65534',
    '--memory=128m',
    '--memory-swap=128m',
    '--cpus=0.5',
    '--pids-limit=32',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m',
    '-e',
    'NODE_NO_WARNINGS=1',
    image,
  ];
}

function defaultSpawn(spec: ContainerSpawnSpec): ChildProcessWithoutNullStreams {
  return spawn(spec.command, spec.args, {
    env: {
      PATH: process.env.PATH ?? '',
      ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

async function defaultRemove(containerName: string): Promise<void> {
  await new Promise<void>(resolve => {
    const rm = spawn('docker', ['rm', '-f', containerName], {
      env: {
        PATH: process.env.PATH ?? '',
        ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { rm.kill('SIGKILL'); } catch { /* ignore */ }
      resolve();
    }, 3000);
    rm.on('close', () => { clearTimeout(timer); resolve(); });
    rm.on('error', () => { clearTimeout(timer); resolve(); });
  });
}

function judgeWorkerSpec(): { filename: string; execArgv: string[] } {
  const isTs = import.meta.url.endsWith('.ts');
  const filename = fileURLToPath(new URL(isTs ? './judge-worker.ts' : './judge-worker.js', import.meta.url));
  return {
    filename,
    execArgv: isTs ? ['--import', import.meta.resolve('tsx')] : [],
  };
}

function mergeLogs(target: string[], incoming: unknown): void {
  if (!Array.isArray(incoming)) return;
  for (const line of incoming) {
    if (target.length >= MAX_DIAGNOSTIC_LINES) break;
    if (typeof line === 'string') target.push(line);
  }
}

export class DockerEvaluator implements CodeEvaluator {
  private readonly image: string;
  private readonly timeoutMs: number;
  private readonly semaphore: Semaphore;
  private readonly spawner: ContainerSpawner;
  private readonly remover: ContainerRemover;

  constructor(options: DockerEvaluatorOptions = {}) {
    const requested = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(requested) || requested < 50 || requested > DEFAULT_TIMEOUT_MS) {
      throw new Error(`Evaluator timeout must be between 50 and ${DEFAULT_TIMEOUT_MS} ms.`);
    }
    this.image = options.image ?? DEFAULT_IMAGE;
    this.timeoutMs = requested;
    this.semaphore = new Semaphore(options.maxConcurrency ?? 4);
    this.spawner = options.spawner ?? defaultSpawn;
    this.remover = options.remover ?? defaultRemove;
  }

  async evaluate(request: EvaluationRequest): Promise<EvaluationResult> {
    const enqueuedAt = Date.now();
    await this.semaphore.acquire();
    const queueTimeMs = Date.now() - enqueuedAt;
    const effectiveTimeoutMs = Math.min(this.timeoutMs, request.timeoutMs ?? this.timeoutMs);

    try {
      const imageId = /^sha256:[a-f0-9]{64}$/.test(this.image) ? this.image
        : await resolveDockerImage(this.image).catch(() => null);
      if (!imageId || imageId !== request.runtimeDigest) {
        return { verdict: 'infra_error', passedTests: 0, totalTests: request.testCases.length, failedTests: [],
          diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Certified runtime unavailable'] },
          executionTimeMs: 0, queueTimeMs, memoryBytes: 0 };
      }
      return await this.executeIsolated(request, effectiveTimeoutMs, queueTimeMs);
    } finally {
      this.semaphore.release();
    }
  }

  private async executeIsolated(
    request: EvaluationRequest,
    timeoutMs: number,
    queueTimeMs: number,
  ): Promise<EvaluationResult> {
    const startedAt = Date.now();
    const editableSet = new Set(request.editablePaths.map(normalizePath));
    const merged = new Map<string, string>();
    for (const file of request.starterFiles) {
      merged.set(normalizePath(file.path), file.content);
    }
    for (const file of request.submittedFiles) {
      const clean = normalizePath(file.path);
      if (editableSet.has(clean)) {
        merged.set(clean, file.content);
      }
    }

    const transpiled: Record<string, string> = {};
    const compilerErrors: string[] = [];
    for (const [filePath, source] of merged.entries()) {
      const compiled = transpileFile(filePath, source);
      if (compiled.errors.length) {
        for (const err of compiled.errors) {
          if (compilerErrors.length < MAX_DIAGNOSTIC_LINES) compilerErrors.push(err);
        }
      } else if (compiled.code !== undefined) {
        transpiled[filePath] = compiled.code;
      }
    }

    if (compilerErrors.length > 0) {
      return {
        verdict: 'failed_compile',
        passedTests: 0,
        totalTests: request.testCases.length,
        failedTests: [],
        diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors },
        executionTimeMs: Math.max(1, Date.now() - startedAt),
        queueTimeMs,
        memoryBytes: 0,
      };
    }

    const compiledTests: CompiledTestCase[] = [];
    for (const tc of request.testCases) {
      const compiledTest = transpileFile(`${tc.testId}.test.js`, tc.testScript);
      if (compiledTest.errors.length || compiledTest.code === undefined) {
        return {
          verdict: 'infra_error',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Test suite compilation error'] },
          executionTimeMs: Math.max(1, Date.now() - startedAt),
          queueTimeMs,
          memoryBytes: 0,
        };
      }
      compiledTests.push({
        testId: tc.testId,
        description: tc.description,
        compiledCode: compiledTest.code,
      });
    }

    const entryPath = request.editablePaths.map(normalizePath).find(p => p in transpiled)
      ?? Object.keys(transpiled)[0]
      ?? '';

    const containerName = `dc-eval-${randomUUID()}`;
    const args = buildDockerRunArgs(request.runtimeDigest, containerName);

    return new Promise(resolve => {
      let settled = false;
      let timedOut = false;
      let outputExceeded = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let containerCode: number | null = null;
      let containerSignal: NodeJS.Signals | null = null;
      const stderrChunks: Buffer[] = [];
      const terminalLogs: string[] = [];
      const browserLogs: string[] = [];
      let judgeWorker: Worker | null = null;
      let pendingRpcResolve: ((msg: Record<string, unknown>) => void) | null = null;
      let loadedResolve: ((msg: Record<string, unknown>) => void) | null = null;

      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawner({ command: 'docker', args, containerName });
      } catch {
        resolve({
          verdict: 'infra_error',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Container runtime unavailable'] },
          executionTimeMs: Math.max(1, Date.now() - startedAt),
          queueTimeMs,
          memoryBytes: 0,
        });
        return;
      }

      const cleanup = () => {
        clearTimeout(killTimer);
        if (judgeWorker) {
          void judgeWorker.terminate().catch(() => {});
          judgeWorker = null;
        }
        try { child.stdin.end(); } catch { /* ignore */ }
      };

      const finish = (result: EvaluationResult, forceRemove = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (forceRemove) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          void this.remover(containerName).finally(() => resolve(result));
        } else {
          resolve(result);
        }
      };

      const killTimer = setTimeout(() => {
        timedOut = true;
        finish({
          verdict: 'failed_resource_limit',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
          executionTimeMs: Math.max(1, Date.now() - startedAt),
          queueTimeMs,
          memoryBytes: 0,
        }, true);
      }, timeoutMs);

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > MAX_OUTPUT_BYTES) {
          outputExceeded = true;
          finish({
            verdict: 'failed_resource_limit',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Output limit exceeded'] },
            executionTimeMs: Math.max(1, Date.now() - startedAt),
            queueTimeMs,
            memoryBytes: 0,
          }, true);
          return;
        }
        stderrChunks.push(chunk);
      });

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > MAX_OUTPUT_BYTES) {
          outputExceeded = true;
          finish({
            verdict: 'failed_resource_limit',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Output limit exceeded'] },
            executionTimeMs: Math.max(1, Date.now() - startedAt),
            queueTimeMs,
            memoryBytes: 0,
          }, true);
        }
      });

      const lineReader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      lineReader.on('line', line => {
        if (!line.trim() || settled) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'loaded' && loadedResolve) {
          const fn = loadedResolve;
          loadedResolve = null;
          fn(msg);
        } else if (msg.type === 'result' && pendingRpcResolve) {
          const fn = pendingRpcResolve;
          pendingRpcResolve = null;
          fn(msg);
        }
      });

      child.on('error', () => {
        finish({
          verdict: 'infra_error',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Container evaluator unavailable'] },
          executionTimeMs: Math.max(1, Date.now() - startedAt),
          queueTimeMs,
          memoryBytes: 0,
        }, false);
      });

      child.on('close', (code, signal) => {
        containerCode = code;
        containerSignal = signal;
        if (settled) return;
        const stderrText = Buffer.concat(stderrChunks).toString('utf8');
        const elapsed = Math.max(1, Date.now() - startedAt);
        if (timedOut || outputExceeded) {
          finish({
            verdict: 'failed_resource_limit',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: { terminalLogs, browserLogs, compilerErrors: [outputExceeded ? 'Output limit exceeded' : 'Execution time limit exceeded'] },
            executionTimeMs: elapsed,
            queueTimeMs,
            memoryBytes: 0,
          });
          return;
        }
        if (code === 137 || signal === 'SIGKILL' || signal === 'SIGABRT'
            || /heap out of memory|Allocation failed|OOM/i.test(stderrText)) {
          finish({
            verdict: 'failed_resource_limit',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Memory limit exceeded'] },
            executionTimeMs: elapsed,
            queueTimeMs,
            memoryBytes: CONTAINER_MEMORY_BYTES,
          });
          return;
        }
        finish({
          verdict: 'infra_error',
          passedTests: 0,
          totalTests: request.testCases.length,
          failedTests: [],
          diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Container evaluator unavailable'] },
          executionTimeMs: elapsed,
          queueTimeMs,
          memoryBytes: 0,
        });
      });

      child.stdin.on('error', () => {});

      const loadedPromise = new Promise<Record<string, unknown>>(res => {
        loadedResolve = res;
      });
      child.stdin.write(JSON.stringify({
        type: 'load',
        files: transpiled,
        editablePaths: request.editablePaths.map(normalizePath),
        entryPath,
        timeoutMs,
      }) + '\n');

      void loadedPromise.then(loaded => {
        if (settled) return;
        mergeLogs(terminalLogs, loaded.terminalLogs);
        mergeLogs(browserLogs, loaded.browserLogs);

        if (loaded.ok !== true) {
          try { child.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch { /* ignore */ }
          if (loaded.timedOut) {
            finish({
              verdict: 'failed_resource_limit',
              passedTests: 0,
              totalTests: request.testCases.length,
              failedTests: [],
              diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
              executionTimeMs: Math.max(1, Date.now() - startedAt),
              queueTimeMs,
              memoryBytes: 0,
            }, true);
            return;
          }
          const msg = typeof loaded.error === 'string' ? loaded.error : 'Module initialization failed';
          if (terminalLogs.length < MAX_DIAGNOSTIC_LINES) terminalLogs.push(msg);
          finish({
            verdict: 'failed_assertion',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [{ testId: 'module-load', description: 'Module initialization', message: msg }],
            diagnostics: { terminalLogs, browserLogs, compilerErrors: [] },
            executionTimeMs: Math.max(1, Date.now() - startedAt),
            queueTimeMs,
            memoryBytes: 0,
          });
          return;
        }

        // Run hidden test cases in the trusted host worker (never inside the learner container).
        const signalBuffer = new SharedArrayBuffer(8);
        const responseBuffer = new SharedArrayBuffer(MAX_OUTPUT_BYTES * 2);
        const signalView = new Int32Array(signalBuffer);
        const responseBytes = new Uint8Array(responseBuffer);

        const spec = judgeWorkerSpec();
        judgeWorker = new Worker(spec.filename, {
          execArgv: spec.execArgv,
          workerData: {
            testCases: compiledTests,
            timeoutMs: Math.max(25, timeoutMs - (Date.now() - startedAt)),
            signalBuffer,
            responseBuffer,
          },
        });

        judgeWorker.on('message', (msg: Record<string, unknown>) => {
          if (settled) return;
          if (msg.type === 'rpc') {
            pendingRpcResolve = reply => {
              mergeLogs(terminalLogs, reply.terminalLogs);
              mergeLogs(browserLogs, reply.browserLogs);
              const payload = Buffer.from(JSON.stringify(reply), 'utf8');
              const byteLen = Math.min(payload.byteLength, responseBytes.byteLength);
              responseBytes.set(payload.subarray(0, byteLen), 0);
              Atomics.store(signalView, 1, byteLen);
              Atomics.store(signalView, 0, 1);
              Atomics.notify(signalView, 0, 1);
            };
            try {
              child.stdin.write(JSON.stringify({
                type: 'call',
                id: msg.id,
                call: msg.call,
                path: msg.path,
                exportName: msg.exportName,
                args: msg.args,
              }) + '\n');
            } catch {
              pendingRpcResolve?.({ ok: false, error: 'Container communication failed' });
              pendingRpcResolve = null;
            }
          } else if (msg.type === 'done') {
            const res = msg.result as Omit<EvaluationResult, 'executionTimeMs' | 'queueTimeMs' | 'memoryBytes'>;
            mergeLogs(terminalLogs, res.diagnostics.terminalLogs);
            mergeLogs(browserLogs, res.diagnostics.browserLogs);
            try { child.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch { /* ignore */ }
            finish({
              verdict: res.verdict,
              passedTests: res.passedTests,
              totalTests: res.totalTests,
              failedTests: res.failedTests,
              diagnostics: {
                terminalLogs,
                browserLogs,
                compilerErrors: res.diagnostics.compilerErrors,
              },
              executionTimeMs: Math.max(1, Date.now() - startedAt),
              queueTimeMs,
              memoryBytes: containerCode === 137 || containerSignal === 'SIGKILL' ? CONTAINER_MEMORY_BYTES : 0,
            });
          }
        });

        judgeWorker.on('error', () => {
          finish({
            verdict: 'infra_error',
            passedTests: 0,
            totalTests: request.testCases.length,
            failedTests: [],
            diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Trusted judge unavailable'] },
            executionTimeMs: Math.max(1, Date.now() - startedAt),
            queueTimeMs,
            memoryBytes: 0,
          }, true);
        });
      });
    });
  }
}
