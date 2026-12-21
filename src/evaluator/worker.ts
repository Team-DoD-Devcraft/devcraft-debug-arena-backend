import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import type { StarterFile, TestCase } from '../challenges/validation.js';
import type { EvaluationResult, FailedTestSummary } from './types.js';

const MAX_DIAGNOSTIC_LINES = 32;
const MAX_LINE_BYTES = 1024;

interface WorkerInput {
  starterFiles: StarterFile[];
  editablePaths: string[];
  submittedFiles: StarterFile[];
  testCases: TestCase[];
  timeoutMs: number;
}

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

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function nullProto<T extends (...args: never[]) => unknown>(fn: T): T {
  Object.setPrototypeOf(fn, null);
  return fn;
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
          assert.deepEqual(actual, expected);
          equal = true;
        } catch {
          equal = false;
        }
        check(equal, `Expected deep equality with ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
      },
      toStrictEqual(expected: unknown) {
        let equal: boolean;
        try {
          assert.deepStrictEqual(actual, expected);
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
    .map(diag => {
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, ' ');
      return `${filePath}: ${msg}`;
    });
  if (errors.length) return { errors };
  return { code: result.outputText, errors: [] };
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes('Script execution timed out') || error.name === 'TimeoutError';
}

// Script evaluated inside the learner's isolated VM realm so React, console, module cache,
// and require wrappers hold VM-realm prototypes rather than host-realm prototypes.
const LEARNER_BOOTSTRAP = `
(function(logBridge, lookupBridge) {
  let hookIndex = 0;
  let hookStates = [];
  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: { ...(props || {}), children: children.length <= 1 ? children[0] : children },
      };
    },
    useState(initial) {
      const idx = hookIndex++;
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next) => {
        const prev = hookStates[idx];
        hookStates[idx] = typeof next === 'function' ? next(prev) : next;
      };
      return [hookStates[idx], setState];
    },
    useEffect() {},
    useMemo(factory) { return factory(); },
    useCallback(fn) { return fn; },
    useRef(initialValue) {
      const idx = hookIndex++;
      if (!(idx in hookStates)) {
        hookStates[idx] = { current: initialValue };
      }
      return hookStates[idx];
    },
  };
  const jsxRuntime = {
    jsx(type, props) { return React.createElement(type, props); },
    jsxs(type, props) { return React.createElement(type, props); },
    Fragment: React.Fragment,
  };
  globalThis.React = React;
  globalThis.console = {
    log: (...args) => logBridge('terminal', args.map(String).join(' ')),
    info: (...args) => logBridge('terminal', args.map(String).join(' ')),
    warn: (...args) => logBridge('browser', args.map(String).join(' ')),
    error: (...args) => logBridge('browser', args.map(String).join(' ')),
  };

  const moduleCache = Object.create(null);
  function loadModule(requestPath, fromFile) {
    if (requestPath === 'react') return React;
    if (requestPath === 'react/jsx-runtime') return jsxRuntime;
    const resolved = lookupBridge(String(requestPath), String(fromFile || ''));
    if (!resolved) throw new Error('Module not found: ' + requestPath);
    if (Object.hasOwn(moduleCache, resolved)) return moduleCache[resolved].exports;
    const mod = { exports: {} };
    moduleCache[resolved] = mod;
    const factory = globalThis.__dcFactories[resolved];
    if (typeof factory !== 'function') throw new Error('Module factory missing: ' + resolved);
    const dirname = resolved.includes('/') ? resolved.slice(0, resolved.lastIndexOf('/')) : '.';
    factory(mod.exports, (id) => loadModule(id, resolved), mod, resolved, dirname);
    return mod.exports;
  }

  globalThis.__dcFactories = Object.create(null);
  globalThis.__dcResetHooks = () => { hookIndex = 0; };
  globalThis.__dcLoad = (entry) => loadModule(entry, '');
})
`;

async function runWorker(input: WorkerInput): Promise<Omit<EvaluationResult, 'queueTimeMs'>> {
  const startedAt = Date.now();
  const terminalLogs: string[] = [];
  const browserLogs: string[] = [];
  const compilerErrors: string[] = [];

  const editableSet = new Set(input.editablePaths.map(normalizePath));
  const merged = new Map<string, string>();
  for (const file of input.starterFiles) {
    merged.set(normalizePath(file.path), file.content);
  }
  for (const file of input.submittedFiles) {
    const clean = normalizePath(file.path);
    if (editableSet.has(clean)) {
      merged.set(clean, file.content);
    }
  }

  const transpiled = new Map<string, string>();
  for (const [filePath, source] of merged.entries()) {
    const compiled = transpileFile(filePath, source);
    if (compiled.errors.length) {
      for (const err of compiled.errors) pushBounded(compilerErrors, err);
    } else if (compiled.code !== undefined) {
      transpiled.set(filePath, compiled.code);
    }
  }

  if (compilerErrors.length) {
    return {
      verdict: 'failed_compile',
      passedTests: 0,
      totalTests: input.testCases.length,
      failedTests: [],
      diagnostics: { terminalLogs, browserLogs, compilerErrors },
      executionTimeMs: Math.max(1, Date.now() - startedAt),
      memoryBytes: process.memoryUsage().rss,
    };
  }

  // Create an isolated VM context with string code-generation and WASM disabled,
  // and pass zero host-realm constructors or prototype-bearing callbacks.
  const learnerContext = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });

  function remainingMs(): number {
    return Math.max(25, input.timeoutMs - (Date.now() - startedAt));
  }

  const logBridge = nullProto((channel: string, line: string) => {
    pushBounded(channel === 'browser' ? browserLogs : terminalLogs, line);
  });

  const lookupBridge = nullProto((requestPath: string, fromFile: string): string | null => {
    const baseDir = fromFile ? path.posix.dirname(fromFile) : '.';
    const resolvedBase = normalizePath(path.posix.normalize(path.posix.join(baseDir, requestPath)));
    const candidates = [
      resolvedBase,
      `${resolvedBase}.js`,
      `${resolvedBase}.jsx`,
      `${resolvedBase}.json`,
      `${resolvedBase}.css`,
    ];
    return candidates.find(candidate => transpiled.has(candidate)) ?? null;
  });

  const bootstrapFn = new vm.Script(LEARNER_BOOTSTRAP, { filename: 'bootstrap.js' }).runInContext(
    learnerContext,
    { timeout: remainingMs() },
  ) as (log: typeof logBridge, lookup: typeof lookupBridge) => void;
  bootstrapFn(logBridge, lookupBridge);

  const registerFactory = new vm.Script(
    '(function(name, fn) { globalThis.__dcFactories[name] = fn; })',
    { filename: 'register.js' },
  ).runInContext(learnerContext, { timeout: remainingMs() }) as (name: string, fn: unknown) => void;

  try {
    for (const [filePath, compiledCode] of transpiled.entries()) {
      const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${compiledCode}\n})`;
      const fn = new vm.Script(wrapped, { filename: filePath }).runInContext(learnerContext, {
        timeout: remainingMs(),
      });
      registerFactory(filePath, fn);
    }
  } catch (err) {
    if (isTimeoutError(err)) {
      return {
        verdict: 'failed_resource_limit',
        passedTests: 0,
        totalTests: input.testCases.length,
        failedTests: [],
        diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
        executionTimeMs: Date.now() - startedAt,
        memoryBytes: process.memoryUsage().rss,
      };
    }
    const msg = scrubLine(err instanceof Error ? err.message : String(err));
    return {
      verdict: 'failed_compile',
      passedTests: 0,
      totalTests: input.testCases.length,
      failedTests: [],
      diagnostics: { terminalLogs, browserLogs, compilerErrors: [msg] },
      executionTimeMs: Math.max(1, Date.now() - startedAt),
      memoryBytes: process.memoryUsage().rss,
    };
  }

  const loadInVm = new vm.Script('globalThis.__dcLoad', { filename: 'load.js' }).runInContext(
    learnerContext,
    { timeout: remainingMs() },
  ) as (entry: string) => unknown;
  const resetHooksInVm = new vm.Script('globalThis.__dcResetHooks', { filename: 'hooks.js' }).runInContext(
    learnerContext,
    { timeout: remainingMs() },
  ) as () => void;

  const primaryPath = input.editablePaths.map(normalizePath).find(p => transpiled.has(p))
    ?? [...transpiled.keys()][0]
    ?? '';
  let primaryExports: unknown = {};
  try {
    if (primaryPath) {
      primaryExports = loadInVm(primaryPath);
    }
  } catch (err) {
    if (isTimeoutError(err)) {
      return {
        verdict: 'failed_resource_limit',
        passedTests: 0,
        totalTests: input.testCases.length,
        failedTests: [],
        diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
        executionTimeMs: Date.now() - startedAt,
        memoryBytes: process.memoryUsage().rss,
      };
    }
    const msg = scrubLine(err instanceof Error ? err.message : String(err));
    pushBounded(terminalLogs, msg);
    return {
      verdict: 'failed_assertion',
      passedTests: 0,
      totalTests: input.testCases.length,
      failedTests: [{ testId: 'module-load', description: 'Module initialization', message: msg }],
      diagnostics: { terminalLogs, browserLogs, compilerErrors },
      executionTimeMs: Math.max(1, Date.now() - startedAt),
      memoryBytes: process.memoryUsage().rss,
    };
  }

  // Trusted Judge Context: hidden test scripts run outside learnerContext and cannot be tampered with by learner code.
  const expect = createExpect();
  const failedTests: FailedTestSummary[] = [];
  let passedTests = 0;

  function observe(...args: unknown[]): unknown {
    resetHooksInVm();
    if (typeof primaryExports === 'function') {
      return (primaryExports as (...a: unknown[]) => unknown)(...args);
    }
    if (primaryExports && typeof primaryExports === 'object') {
      const record = primaryExports as Record<string, unknown>;
      if (typeof record.observe === 'function') return (record.observe as (...a: unknown[]) => unknown)(...args);
      if (typeof record.default === 'function') return (record.default as (...a: unknown[]) => unknown)(...args);
      const firstFn = Object.values(record).find(v => typeof v === 'function');
      if (typeof firstFn === 'function') return (firstFn as (...a: unknown[]) => unknown)(...args);
      return primaryExports;
    }
    return primaryExports;
  }

  const judgeConsole = {
    log: (...args: unknown[]) => pushBounded(terminalLogs, args.map(String).join(' ')),
    info: (...args: unknown[]) => pushBounded(terminalLogs, args.map(String).join(' ')),
    warn: (...args: unknown[]) => pushBounded(browserLogs, args.map(String).join(' ')),
    error: (...args: unknown[]) => pushBounded(browserLogs, args.map(String).join(' ')),
  };

  for (const testCase of input.testCases) {
    if (Date.now() - startedAt >= input.timeoutMs) {
      return {
        verdict: 'failed_resource_limit',
        passedTests,
        totalTests: input.testCases.length,
        failedTests,
        diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
        executionTimeMs: Date.now() - startedAt,
        memoryBytes: process.memoryUsage().rss,
      };
    }

    const compiledTest = transpileFile(`${testCase.testId}.test.js`, testCase.testScript);
    if (compiledTest.errors.length || compiledTest.code === undefined) {
      return {
        verdict: 'infra_error',
        passedTests,
        totalTests: input.testCases.length,
        failedTests,
        diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Test suite compilation error'] },
        executionTimeMs: Date.now() - startedAt,
        memoryBytes: process.memoryUsage().rss,
      };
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
        importModule: (p: string) => loadInVm(p),
        require: (p: string) => loadInVm(p),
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
      const script = new vm.Script(compiledTest.code, { filename: `${testCase.testId}.test.js` });
      script.runInContext(judgeContext, { timeout: remainingMs() });

      for (const entry of registered) {
        if (Date.now() - startedAt >= input.timeoutMs) {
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
        return {
          verdict: 'failed_resource_limit',
          passedTests,
          totalTests: input.testCases.length,
          failedTests,
          diagnostics: { terminalLogs, browserLogs, compilerErrors: ['Execution time limit exceeded'] },
          executionTimeMs: Date.now() - startedAt,
          memoryBytes: process.memoryUsage().rss,
        };
      }
      const message = scrubLine(err instanceof Error ? err.message : String(err));
      pushBounded(terminalLogs, `${testCase.description}: ${message}`);
      failedTests.push({
        testId: testCase.testId,
        description: testCase.description,
        message,
      });
    }
  }

  return {
    verdict: failedTests.length === 0 ? 'passed' : 'failed_assertion',
    passedTests,
    totalTests: input.testCases.length,
    failedTests,
    diagnostics: { terminalLogs, browserLogs, compilerErrors },
    executionTimeMs: Math.max(1, Date.now() - startedAt),
    memoryBytes: process.memoryUsage().rss,
  };
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as WorkerInput;
  const result = await runWorker(input);
  // Write the evaluation result over dedicated fd 3 so stdout cannot spoof verdicts.
  fs.writeSync(3, JSON.stringify(result));
}

main().catch(error => {
  process.stderr.write(scrubLine(error instanceof Error ? error.message : 'Worker failure'));
  process.exitCode = 1;
});
