import assert from 'node:assert/strict';
import vm from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';
import type { FailedTestSummary } from './types.js';

export interface CompiledTestCase {
  testId: string;
  description: string;
  compiledCode: string;
}

interface JudgeWorkerData {
  testCases: CompiledTestCase[];
  timeoutMs: number;
  signalBuffer: SharedArrayBuffer;
  responseBuffer: SharedArrayBuffer;
}

interface RpcResponse {
  ok: boolean;
  timedOut?: boolean;
  error?: string;
  value?: unknown;
}

const MAX_DIAGNOSTIC_LINES = 32;
const MAX_LINE_BYTES = 1024;

function scrubLine(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const single = text.replace(/\r?\n/g, ' ').trim();
  const buf = Buffer.from(single, 'utf8');
  return buf.byteLength <= MAX_LINE_BYTES ? single : buf.subarray(0, MAX_LINE_BYTES).toString('utf8');
}

function pushBounded(target: string[], line: unknown): void {
  if (target.length < MAX_DIAGNOSTIC_LINES) {
    target.push(scrubLine(line));
  }
}

function createExpect() {
  function buildMatchers(actual: unknown, negated: boolean) {
    const check = (pass: boolean, message: string) => {
      if (negated ? pass : !pass) {
        throw new Error(negated ? `Expected condition not to hold: ${message}` : message);
      }
    };
    return {
      toBe(expected: unknown) {
        check(Object.is(actual, expected), `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
      },
      toEqual(expected: unknown) {
        let equal: boolean;
        try {
          assert.deepStrictEqual(structuredClone(actual), structuredClone(expected));
          equal = true;
        } catch {
          equal = false;
        }
        check(equal, `Expected deep equality with ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
      },
      toStrictEqual(expected: unknown) {
        let equal: boolean;
        try {
          assert.deepStrictEqual(structuredClone(actual), structuredClone(expected));
          equal = true;
        } catch {
          equal = false;
        }
        check(equal, `Expected strict equality with ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
      },
      toContain(item: unknown) {
        const has = typeof actual === 'string'
          ? actual.includes(String(item))
          : Array.isArray(actual) && actual.includes(item);
        check(has, `Expected value to contain ${JSON.stringify(item)}`);
      },
      toMatch(pattern: RegExp | string) {
        const text = typeof actual === 'string' ? actual : String(actual ?? '');
        const matched = typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text);
        check(matched, `Expected "${text}" to match ${String(pattern)}`);
      },
      toBeTruthy() {
        check(Boolean(actual), `Expected truthy value, received ${JSON.stringify(actual)}`);
      },
      toBeFalsy() {
        check(!actual, `Expected falsy value, received ${JSON.stringify(actual)}`);
      },
      toBeNull() {
        check(actual === null, `Expected null, received ${JSON.stringify(actual)}`);
      },
      toBeUndefined() {
        check(actual === undefined, `Expected undefined, received ${JSON.stringify(actual)}`);
      },
      toBeDefined() {
        check(actual !== undefined, 'Expected value to be defined');
      },
      toBeGreaterThan(expected: number) {
        check(typeof actual === 'number' && actual > expected, `Expected ${String(actual)} > ${expected}`);
      },
      toBeGreaterThanOrEqual(expected: number) {
        check(typeof actual === 'number' && actual >= expected, `Expected ${String(actual)} >= ${expected}`);
      },
      toBeLessThan(expected: number) {
        check(typeof actual === 'number' && actual < expected, `Expected ${String(actual)} < ${expected}`);
      },
      toBeLessThanOrEqual(expected: number) {
        check(typeof actual === 'number' && actual <= expected, `Expected ${String(actual)} <= ${expected}`);
      },
      toHaveLength(expected: number) {
        const len = actual && typeof actual === 'object' && 'length' in actual
          ? (actual as { length: unknown }).length
          : typeof actual === 'string' ? actual.length : undefined;
        check(len === expected, `Expected length ${expected}, received ${String(len)}`);
      },
      toThrow(expected?: string | RegExp) {
        let threw: unknown = null;
        let didThrow = false;
        if (typeof actual !== 'function') {
          throw new Error('toThrow() requires a function');
        }
        try {
          (actual as () => unknown)();
        } catch (err) {
          didThrow = true;
          threw = err;
        }
        const msg = threw instanceof Error ? threw.message : String(threw ?? '');
        const matches = !expected || (typeof expected === 'string' ? msg.includes(expected) : expected.test(msg));
        check(didThrow && matches, didThrow ? `Error "${msg}" did not match ${String(expected)}` : 'Expected function to throw');
      },
    };
  }

  return function expect(actual: unknown) {
    return {
      ...buildMatchers(actual, false),
      not: buildMatchers(actual, true),
    };
  };
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.message.includes('Script execution timed out') || error.name === 'TimeoutError');
}

function runJudge(): void {
  const data = workerData as JudgeWorkerData;
  const signal = new Int32Array(data.signalBuffer);
  const responseBytes = new Uint8Array(data.responseBuffer);
  const startedAt = Date.now();
  const terminalLogs: string[] = [];
  const browserLogs: string[] = [];
  const failedTests: FailedTestSummary[] = [];
  let passedTests = 0;

  function remainingMs(): number {
    return Math.max(25, data.timeoutMs - (Date.now() - startedAt));
  }

  let seq = 0;
  function rpcSync(call: string, payload: Record<string, unknown>): unknown {
    seq += 1;
    Atomics.store(signal, 0, 0);
    parentPort!.postMessage({ type: 'rpc', id: seq, call, ...payload });
    const waitStatus = Atomics.wait(signal, 0, 0, remainingMs());
    if (waitStatus === 'timed-out') {
      throw Object.assign(new Error('Script execution timed out'), { name: 'TimeoutError' });
    }
    const length = Atomics.load(signal, 1);
    const jsonText = Buffer.from(responseBytes.subarray(0, length)).toString('utf8');
    const reply = JSON.parse(jsonText) as RpcResponse;
    if (!reply.ok) {
      if (reply.timedOut) {
        throw Object.assign(new Error('Script execution timed out'), { name: 'TimeoutError' });
      }
      throw new Error(reply.error || 'Learner execution failed');
    }
    return reply.value;
  }

  function observe(...args: unknown[]): unknown {
    return rpcSync('observe', { args });
  }

  function importModule(modulePath: string): unknown {
    const info = rpcSync('inspect', { path: modulePath }) as {
      kind: 'function' | 'object' | 'value';
      keys: Array<{ key: string; isFn: boolean }>;
    };
    if (info.kind === 'function') {
      return (...args: unknown[]) => rpcSync('module', { path: modulePath, exportName: null, args });
    }
    if (info.kind === 'value') {
      return rpcSync('module', { path: modulePath, exportName: null, args: [] });
    }
    const obj: Record<string, unknown> = {};
    for (const entry of info.keys) {
      if (entry.isFn) {
        obj[entry.key] = (...args: unknown[]) => rpcSync('module', { path: modulePath, exportName: entry.key, args });
      }
    }
    return obj;
  }

  const expect = createExpect();
  const judgeConsole = {
    log: (...args: unknown[]) => pushBounded(terminalLogs, args.map(String).join(' ')),
    info: (...args: unknown[]) => pushBounded(terminalLogs, args.map(String).join(' ')),
    warn: (...args: unknown[]) => pushBounded(browserLogs, args.map(String).join(' ')),
    error: (...args: unknown[]) => pushBounded(browserLogs, args.map(String).join(' ')),
  };

  const runAsync = async () => {
    for (const testCase of data.testCases) {
      if (Date.now() - startedAt >= data.timeoutMs) {
        parentPort!.postMessage({
          type: 'done',
          result: {
            verdict: 'failed_resource_limit',
            passedTests,
            totalTests: data.testCases.length,
            failedTests,
            diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
          },
        });
        return;
      }

      const registered: Array<{ name: string; fn: () => unknown | Promise<unknown> }> = [];
      const testFn = (name: string, fn: () => unknown | Promise<unknown>) => {
        registered.push({ name, fn });
      };
      const describe = (_name: string, suiteFn: () => void) => {
        suiteFn();
      };
      const judgeContext = vm.createContext(
        {
          describe,
          test: testFn,
          it: testFn,
          expect,
          observe,
          importModule,
          require: importModule,
          console: judgeConsole,
          Promise,
          JSON,
          Object,
          Array,
          Error,
        },
        { codeGeneration: { strings: false, wasm: false } },
      );

      try {
        const script = new vm.Script(testCase.compiledCode, { filename: `${testCase.testId}.test.js` });
        script.runInContext(judgeContext, { timeout: remainingMs() });

        if (!registered.length) throw new Error('Missing registered behavioral test');
        for (const entry of registered) {
          if (Date.now() - startedAt >= data.timeoutMs) {
            throw Object.assign(new Error('Script execution timed out'), { name: 'TimeoutError' });
          }
          const maybePromise = entry.fn();
          if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
            await Promise.race([
              maybePromise,
              new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('Script execution timed out'), { name: 'TimeoutError' })), remainingMs())),
            ]);
          }
        }
        passedTests += 1;
      } catch (err) {
        if (isTimeoutError(err)) {
          parentPort!.postMessage({
            type: 'done',
            result: {
              verdict: 'failed_resource_limit',
              passedTests,
              totalTests: data.testCases.length,
              failedTests,
              diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
            },
          });
          return;
        }
        const message = 'Behavior did not satisfy the private test.';
        pushBounded(terminalLogs, `${testCase.description}: ${message}`);
        failedTests.push({
          testId: testCase.testId,
          description: testCase.description,
          message,
        });
      }
    }

    parentPort!.postMessage({
      type: 'done',
      result: {
        verdict: failedTests.length === 0 ? 'passed' : 'failed_assertion',
        passedTests,
        totalTests: data.testCases.length,
        failedTests,
        diagnostics: { terminalLogs, browserLogs, compilerErrors: [] },
      },
    });
  };

  runAsync().catch(err => {
    parentPort!.postMessage({
      type: 'done',
      result: {
        verdict: 'infra_error',
        passedTests,
        totalTests: data.testCases.length,
        failedTests,
        diagnostics: {
          terminalLogs,
          browserLogs,
          compilerErrors: [scrubLine(err instanceof Error ? err.message : 'Judge worker error')],
        },
      },
    });
  });
}

runJudge();
