import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { evaluatorImage, evaluatorMode } from '../src/config/env.ts';
import { buildDockerRunArgs, DockerEvaluator } from '../src/evaluator/docker-evaluator.ts';

const learnerRunnerPath = fileURLToPath(new URL('../src/evaluator/learner-runner.mjs', import.meta.url));

function createSimulatedContainerEvaluator(options = {}) {
  const observedStdinPayloads = [];
  const removedContainers = [];
  let spawnedArgs = [];

  const evaluator = new DockerEvaluator({
    image: 'sha256:' + 'a'.repeat(64),
    timeoutMs: options.timeoutMs ?? 3000,
    spawner: spec => {
      spawnedArgs = spec.args;
      const child = spawn(
        process.execPath,
        [
          '--max-old-space-size=96',
          '--disallow-code-generation-from-strings',
          '--permission',
          `--allow-fs-read=${learnerRunnerPath}`,
          learnerRunnerPath,
        ],
        {
          env: { NODE_NO_WARNINGS: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => {
        observedStdinPayloads.push(String(chunk));
        return origWrite(chunk, ...rest);
      };
      return child;
    },
    remover: async name => {
      removedContainers.push(name);
    },
  });

  return { evaluator, observedStdinPayloads, removedContainers, getSpawnedArgs: () => spawnedArgs };
}

test('buildDockerRunArgs enforces full Linux container hardening and omits host secrets/mounts', () => {
  const args = buildDockerRunArgs('devcraft-arena-evaluator:latest', 'dc-eval-test');
  const joined = args.join(' ');
  for (const required of [
    '--rm',
    '--init',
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
  ]) {
    assert.ok(args.includes(required), `Missing required hardening flag: ${required}`);
  }
  assert.ok(!args.includes('-v') && !args.includes('--volume') && !args.includes('--mount'));
  assert.ok(!joined.includes('docker.sock'));
  assert.ok(!joined.includes('MONGO_URI') && !joined.includes('REDIS_URL') && !joined.includes('AUTH_'));
});

test('env configuration enforces docker mode in production and validates image references', () => {
  assert.equal(evaluatorMode({}), 'docker');
  assert.equal(evaluatorMode({ NODE_ENV: 'production' }), 'docker');
  assert.equal(evaluatorMode({ NODE_ENV: 'development', EVALUATOR_MODE: 'isolated-process-dev' }), 'isolated-process-dev');
  assert.throws(() => evaluatorMode({ NODE_ENV: 'production', EVALUATOR_MODE: 'isolated-process-dev' }));
  assert.throws(() => evaluatorMode({ EVALUATOR_MODE: 'host-eval' }));
  assert.equal(evaluatorImage({}), 'devcraft-arena-evaluator:latest');
  assert.throws(() => evaluatorImage({ EVALUATOR_IMAGE: 'bad image;rm -rf /' }));
});

test('fails safely with infra_error when Docker is unavailable without falling back to host execution', async () => {
  let hostCodeRan = false;
  const fakeMissingDocker = new DockerEvaluator({
    image: 'sha256:' + 'a'.repeat(64),
    spawner: () => {
      const emitter = new EventEmitter();
      emitter.stdin = new PassThrough();
      emitter.stdout = new PassThrough();
      emitter.stderr = new PassThrough();
      emitter.kill = () => true;
      queueMicrotask(() => emitter.emit('error', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })));
      return emitter;
    },
    remover: async () => {},
  });

  const result = await fakeMissingDocker.evaluate({
    sessionId: 'no-docker',
    attemptId: '1',
    challengeSlug: 'no-docker',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'a.js', content: 'export const x = () => 1;' }],
    editablePaths: ['a.js'],
    submittedFiles: [{ path: 'a.js', content: 'export const x = () => { return 2; };' }],
    testCases: [{ testId: 't', description: 'test', testScript: 'test("t", () => expect(observe()).toBe(2));' }],
  });

  assert.equal(hostCodeRan, false);
  assert.equal(result.verdict, 'infra_error');
  assert.equal(result.passedTests, 0);
});

test('separates untrusted learner execution from trusted host judge and hides private test scripts', async () => {
  const { evaluator, observedStdinPayloads, getSpawnedArgs } = createSimulatedContainerEvaluator();
  const secretToken = 'SUPER_HIDDEN_TEST_ASSERTION_XYZ';

  const result = await evaluator.evaluate({
    sessionId: 'sep-1',
    attemptId: '1',
    challengeSlug: 'counter',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'Counter.jsx', content: 'export const next = n => n + 1;' }],
    editablePaths: ['Counter.jsx'],
    submittedFiles: [{ path: 'Counter.jsx', content: 'export const next = n => n + 2;' }],
    testCases: [{
      testId: 'adds-two',
      description: 'Adds two',
      testScript: `const marker = '${secretToken}'; test('adds two', () => { expect(observe(3)).toBe(5); expect(importModule('./Counter.jsx').next(4)).toBe(6); });`,
    }],
  });

  assert.equal(result.verdict, 'passed', JSON.stringify(result));
  assert.equal(result.passedTests, 1);
  assert.ok(getSpawnedArgs().includes('--network=none'));
  // Hidden test scripts must NEVER enter the learner container's stdin.
  const allStdin = observedStdinPayloads.join('\n');
  assert.ok(!allStdin.includes(secretToken));
  assert.ok(!allStdin.includes('toBe(5)'));
});

test('blocks fs, network, subprocesses, env secrets, and VM escapes inside learner runner', async () => {
  const prevSecret = process.env.SENSITIVE_TEST_SECRET;
  process.env.SENSITIVE_TEST_SECRET = 'do-not-leak-secret';
  try {
    const { evaluator } = createSimulatedContainerEvaluator();
    const probes = [
      `export const run = () => { try { return require('node:fs').readFileSync('.env', 'utf8'); } catch { return 'BLOCKED'; } };`,
      `export const run = () => { try { return require('node:child_process').execSync('whoami'); } catch { return 'BLOCKED'; } };`,
      `export const run = () => { try { return typeof fetch !== 'undefined' ? 'NET' : 'BLOCKED'; } catch { return 'BLOCKED'; } };`,
      `export const run = () => { try { return typeof process !== 'undefined' ? process.env.SENSITIVE_TEST_SECRET : 'BLOCKED'; } catch { return 'BLOCKED'; } };`,
      `export const run = () => { try { return console.log.constructor('return process')(); } catch { return 'BLOCKED'; } };`,
      `export const run = () => { try { return eval('1+1'); } catch { return 'BLOCKED'; } };`,
    ];

    for (const code of probes) {
      const res = await evaluator.evaluate({
        sessionId: 'sec-probe',
        attemptId: '1',
        challengeSlug: 'sec-probe',
        revisionId: '1',
        runtimeDigest: 'sha256:' + 'a'.repeat(64),
        starterFiles: [{ path: 'probe.js', content: 'export const run = () => null;' }],
        editablePaths: ['probe.js'],
        submittedFiles: [{ path: 'probe.js', content: code }],
        testCases: [{ testId: 'blocked', description: 'Blocked', testScript: "test('b', () => expect(observe()).toBe('BLOCKED'));" }],
      });
      assert.equal(res.verdict, 'passed', JSON.stringify(res));
      assert.ok(!JSON.stringify(res).includes('do-not-leak-secret'));
    }
  } finally {
    if (prevSecret === undefined) delete process.env.SENSITIVE_TEST_SECRET;
    else process.env.SENSITIVE_TEST_SECRET = prevSecret;
  }
});

test('enforces timeouts, CPU loops, output size caps, memory OOM classification, and container cleanup', async () => {
  const { evaluator, removedContainers } = createSimulatedContainerEvaluator({ timeoutMs: 250 });

  // 1) Compile error fails before spawning any container.
  const compileFail = await evaluator.evaluate({
    sessionId: 'c1',
    attemptId: '1',
    challengeSlug: 'c1',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'a.js', content: 'export const f = () => 1;' }],
    editablePaths: ['a.js'],
    submittedFiles: [{ path: 'a.js', content: 'export const f = ( => {' }],
    testCases: [{ testId: 't', description: 't', testScript: 'test("t", () => expect(observe()).toBe(1));' }],
  });
  assert.equal(compileFail.verdict, 'failed_compile');

  // 2) Infinite CPU loop times out and triggers container cleanup.
  const cpuLoop = await evaluator.evaluate({
    sessionId: 'cpu',
    attemptId: '1',
    challengeSlug: 'cpu',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'a.js', content: 'export const f = () => 1;' }],
    editablePaths: ['a.js'],
    submittedFiles: [{ path: 'a.js', content: 'export const f = () => { while (true) {} };' }],
    testCases: [{ testId: 't', description: 't', testScript: 'test("t", () => expect(observe()).toBe(1));' }],
  });
  assert.equal(cpuLoop.verdict, 'failed_resource_limit');
  assert.ok(removedContainers.length >= 1);

  // 3) Excessive stdout payload (>64 KiB) triggers output limit and container cleanup.
  const outputFlood = await evaluator.evaluate({
    sessionId: 'flood',
    attemptId: '1',
    challengeSlug: 'flood',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'a.js', content: 'export const f = () => 1;' }],
    editablePaths: ['a.js'],
    submittedFiles: [{ path: 'a.js', content: "export const f = () => 'x'.repeat(70_000);" }],
    testCases: [{ testId: 't', description: 't', testScript: 'test("t", () => expect(observe()).toBe(1));' }],
  });
  assert.equal(outputFlood.verdict, 'failed_resource_limit');

  // 4) Simulated container OOM (exit code 137) classifies as failed_resource_limit.
  const oomEvaluator = new DockerEvaluator({
    image: 'sha256:' + 'a'.repeat(64),
    spawner: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => child.emit('close', 137, 'SIGKILL'));
      return child;
    },
    remover: async () => {},
  });
  const oomRes = await oomEvaluator.evaluate({
    sessionId: 'oom',
    attemptId: '1',
    challengeSlug: 'oom',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'a.js', content: 'export const f = () => 1;' }],
    editablePaths: ['a.js'],
    submittedFiles: [{ path: 'a.js', content: 'export const f = () => new Array(1e9);' }],
    testCases: [{ testId: 't', description: 't', testScript: 'test("t", () => expect(observe()).toBe(1));' }],
  });
  assert.equal(oomRes.verdict, 'failed_resource_limit');
});

test('an incompatible certified runtime is rejected before spawning a container', async () => {
  let spawned = false;
  const evaluator = new DockerEvaluator({
    image: 'sha256:' + 'a'.repeat(64),
    spawner: () => { spawned = true; throw new Error('Unexpected spawn'); },
  });
  const result = await evaluator.evaluate({ runtimeDigest: 'sha256:' + 'b'.repeat(64), testCases: [] });
  assert.equal(result.verdict, 'infra_error');
  assert.equal(spawned, false);
});
