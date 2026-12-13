import path from 'node:path';
import readline from 'node:readline';
import vm from 'node:vm';

const MAX_DIAGNOSTIC_LINES = 32;
const MAX_LINE_BYTES = 1024;

function scrubLine(raw) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const single = text.replace(/\r?\n/g, ' ').trim();
  const buf = Buffer.from(single, 'utf8');
  return buf.byteLength <= MAX_LINE_BYTES ? single : buf.subarray(0, MAX_LINE_BYTES).toString('utf8');
}

function pushBounded(target, line) {
  if (target.length < MAX_DIAGNOSTIC_LINES) {
    target.push(scrubLine(line));
  }
}

function normalizePath(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '');
}

function nullProto(fn) {
  Object.setPrototypeOf(fn, null);
  return fn;
}

function safeSerialize(value, depth = 0) {
  if (depth > 8) return '[MaxDepth]';
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return value;
  if (kind === 'bigint') return value.toString();
  if (kind === 'symbol') return value.toString();
  if (kind === 'function') return '[Function]';
  if (Array.isArray(value)) {
    return value.slice(0, 200).map(item => safeSerialize(item, depth + 1));
  }
  if (value instanceof Error) {
    return { __error__: true, name: scrubLine(value.name), message: scrubLine(value.message) };
  }
  if (kind === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= 100) break;
      out[k] = safeSerialize(v, depth + 1);
      count += 1;
    }
    return out;
  }
  return String(value);
}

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
  globalThis.__dcCallObserve = (primary, args) => {
    hookIndex = 0;
    if (typeof primary === 'function') return primary(...args);
    if (primary && typeof primary === 'object') {
      if (typeof primary.observe === 'function') return primary.observe(...args);
      if (typeof primary.default === 'function') return primary.default(...args);
      for (const value of Object.values(primary)) {
        if (typeof value === 'function') return value(...args);
      }
    }
    return primary;
  };
  globalThis.__dcCallExport = (entry, exportName, args) => {
    hookIndex = 0;
    const mod = loadModule(entry, '');
    if (!exportName) {
      return typeof mod === 'function' ? mod(...args) : mod;
    }
    if (mod && (typeof mod === 'object' || typeof mod === 'function') && typeof mod[exportName] === 'function') {
      return mod[exportName](...args);
    }
    throw new Error('Export is not callable: ' + exportName);
  };
  globalThis.__dcInspectExports = (entry) => {
    const mod = loadModule(entry, '');
    if (typeof mod === 'function') return { kind: 'function', keys: [] };
    if (mod && typeof mod === 'object') {
      return {
        kind: 'object',
        keys: Object.keys(mod).map(k => ({ key: k, isFn: typeof mod[k] === 'function' })),
      };
    }
    return { kind: 'value', keys: [] };
  };
})
`;

function isTimeoutError(error) {
  return error instanceof Error && (error.message.includes('Script execution timed out') || error.name === 'TimeoutError');
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

let learnerContext = null;
let loadInVm = null;
let callObserveInVm = null;
let callExportInVm = null;
let inspectExportsInVm = null;
let primaryExports = {};
let entryPath = '';
let deadlineAt = Date.now() + 3000;
const terminalLogs = [];
const browserLogs = [];

function remainingMs() {
  return Math.max(25, deadlineAt - Date.now());
}

function handleLoad(msg) {
  const files = msg.files && typeof msg.files === 'object' ? msg.files : {};
  const transpiled = new Map();
  for (const [k, v] of Object.entries(files)) {
    if (typeof v === 'string') transpiled.set(normalizePath(k), v);
  }
  const timeoutMs = Number.isSafeInteger(msg.timeoutMs) ? Math.min(3000, Math.max(50, msg.timeoutMs)) : 3000;
  deadlineAt = Date.now() + timeoutMs;
  entryPath = normalizePath(msg.entryPath || [...transpiled.keys()][0] || '');

  learnerContext = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });

  const logBridge = nullProto((channel, line) => {
    pushBounded(channel === 'browser' ? browserLogs : terminalLogs, line);
  });

  const lookupBridge = nullProto((requestPath, fromFile) => {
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
  );
  bootstrapFn(logBridge, lookupBridge);

  const registerFactory = new vm.Script(
    '(function(name, fn) { globalThis.__dcFactories[name] = fn; })',
    { filename: 'register.js' },
  ).runInContext(learnerContext, { timeout: remainingMs() });

  try {
    for (const [filePath, compiledCode] of transpiled.entries()) {
      const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${compiledCode}\n})`;
      const fn = new vm.Script(wrapped, { filename: filePath }).runInContext(learnerContext, {
        timeout: remainingMs(),
      });
      registerFactory(filePath, fn);
    }

    loadInVm = new vm.Script('globalThis.__dcLoad', { filename: 'load.js' }).runInContext(
      learnerContext,
      { timeout: remainingMs() },
    );
    callObserveInVm = new vm.Script('globalThis.__dcCallObserve', { filename: 'obs.js' }).runInContext(
      learnerContext,
      { timeout: remainingMs() },
    );
    callExportInVm = new vm.Script('globalThis.__dcCallExport', { filename: 'exp.js' }).runInContext(
      learnerContext,
      { timeout: remainingMs() },
    );
    inspectExportsInVm = new vm.Script('globalThis.__dcInspectExports', { filename: 'insp.js' }).runInContext(
      learnerContext,
      { timeout: remainingMs() },
    );

    if (entryPath) {
      primaryExports = loadInVm(entryPath);
    }
    send({
      type: 'loaded',
      ok: true,
      terminalLogs: [...terminalLogs],
      browserLogs: [...browserLogs],
    });
  } catch (err) {
    send({
      type: 'loaded',
      ok: false,
      timedOut: isTimeoutError(err),
      error: scrubLine(err instanceof Error ? err.message : String(err)),
      terminalLogs: [...terminalLogs],
      browserLogs: [...browserLogs],
    });
  }
}

async function handleCall(msg) {
  const prevTerm = terminalLogs.length;
  const prevBrowser = browserLogs.length;
  try {
    let result;
    if (msg.call === 'observe') {
      result = callObserveInVm(primaryExports, Array.isArray(msg.args) ? msg.args : []);
    } else if (msg.call === 'inspect') {
      result = inspectExportsInVm(normalizePath(msg.path || entryPath));
    } else if (msg.call === 'module') {
      result = callExportInVm(
        normalizePath(msg.path || entryPath),
        msg.exportName ?? null,
        Array.isArray(msg.args) ? msg.args : [],
      );
    } else {
      throw new Error('Unknown call type');
    }
    if (result && typeof result.then === 'function') {
      result = await Promise.race([
        result,
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('Script execution timed out'), { name: 'TimeoutError' })), remainingMs())),
      ]);
    }
    send({
      type: 'result',
      id: msg.id,
      ok: true,
      value: safeSerialize(result),
      terminalLogs: terminalLogs.slice(prevTerm),
      browserLogs: browserLogs.slice(prevBrowser),
    });
  } catch (err) {
    send({
      type: 'result',
      id: msg.id,
      ok: false,
      timedOut: isTimeoutError(err),
      error: scrubLine(err instanceof Error ? err.message : String(err)),
      terminalLogs: terminalLogs.slice(prevTerm),
      browserLogs: browserLogs.slice(prevBrowser),
    });
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', async line => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ type: 'fatal', error: 'Invalid container input' });
    process.exit(1);
    return;
  }
  if (msg.type === 'load') {
    handleLoad(msg);
  } else if (msg.type === 'call') {
    await handleCall(msg);
  } else if (msg.type === 'shutdown') {
    lines.close();
    process.exit(0);
  }
});
