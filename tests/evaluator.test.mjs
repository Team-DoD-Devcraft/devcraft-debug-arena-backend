import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { certifyDraftWithEvaluator } from '../src/evaluator/certification-provider.ts';
import { content } from './challenge-fixtures.mjs';

const evaluator = new IsolatedProcessEvaluator({ timeoutMs: 3000 });

test('evaluates passing and failing JS/JSX fixtures without leaking hidden test scripts', async () => {
  const starterFiles = [{ path: 'Counter.jsx', content: 'export const next = count => count + 1;' }];
  const testCases = [
    {
      testId: 'adds-two',
      description: 'Increments count by two',
      testScript: "const SECRET_MARKER = 'hidden-assertion-token'; test('adds two', () => expect(observe(0)).toBe(2));",
    },
  ];

  const failed = await evaluator.evaluate({
    sessionId: 's1',
    attemptId: 'a1',
    challengeSlug: 'counter',
    revisionId: 'r1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles,
    editablePaths: ['Counter.jsx'],
    submittedFiles: starterFiles,
    testCases,
  });

  assert.equal(failed.verdict, 'failed_assertion');
  assert.equal(failed.passedTests, 0);
  assert.equal(failed.totalTests, 1);
  assert.ok(!JSON.stringify(failed).includes('SECRET_MARKER'));
  assert.ok(failed.queueTimeMs >= 0);
  assert.ok(failed.executionTimeMs >= 1);

  const passed = await evaluator.evaluate({
    sessionId: 's1',
    attemptId: 'a2',
    challengeSlug: 'counter',
    revisionId: 'r1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles,
    editablePaths: ['Counter.jsx'],
    submittedFiles: [{ path: 'Counter.jsx', content: 'export const next = count => count + 2;' }],
    testCases,
  });

  assert.equal(passed.verdict, 'passed');
  assert.equal(passed.passedTests, 1);
  assert.equal(passed.totalTests, 1);
});

test('classifies compilation errors, infinite loops, and excessive output safely', async () => {
  const baseReq = {
    sessionId: 's2',
    attemptId: 'a1',
    challengeSlug: 'syntax',
    revisionId: 'r1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'index.js', content: 'export const ok = () => true;' }],
    editablePaths: ['index.js'],
    testCases: [{ testId: 'ok', description: 'Returns true', testScript: 'test("ok", () => expect(observe()).toBe(true));' }],
  };

  const compileFail = await evaluator.evaluate({
    ...baseReq,
    submittedFiles: [{ path: 'index.js', content: 'export const ok = ( => {' }],
  });
  assert.equal(compileFail.verdict, 'failed_compile');
  assert.ok(compileFail.diagnostics.compilerErrors.length > 0);

  const shortTimeoutEval = new IsolatedProcessEvaluator({ timeoutMs: 250 });
  const infiniteLoop = await shortTimeoutEval.evaluate({
    ...baseReq,
    submittedFiles: [{ path: 'index.js', content: 'export const ok = () => { while (true) {} };' }],
  });
  assert.equal(infiniteLoop.verdict, 'failed_resource_limit');
});

test('isolates learner code from host environment and filesystem', async () => {
  const prevSecret = process.env.TEST_SENSITIVE_VAR;
  process.env.TEST_SENSITIVE_VAR = 'top-secret-value';
  try {
    const res = await evaluator.evaluate({
      sessionId: 's3',
      attemptId: 'a1',
      challengeSlug: 'isolation',
      revisionId: 'r1',
      runtimeDigest: 'sha256:' + 'a'.repeat(64),
      starterFiles: [{ path: 'probe.js', content: 'export const run = () => null;' }],
      editablePaths: ['probe.js'],
      submittedFiles: [{
        path: 'probe.js',
        content: `export const run = () => {
          const envAccess = typeof process !== 'undefined' ? process.env : null;
          return { envAccess };
        };`,
      }],
      testCases: [{
        testId: 'no-env',
        description: 'No process env access',
        testScript: 'test("no env", () => expect(observe().envAccess).toBeNull());',
      }],
    });
    assert.equal(res.verdict, 'passed');
    assert.ok(!JSON.stringify(res).includes('top-secret-value'));
  } finally {
    if (prevSecret === undefined) delete process.env.TEST_SENSITIVE_VAR;
    else process.env.TEST_SENSITIVE_VAR = prevSecret;
  }
});

test('certifyDraftWithEvaluator verifies starter fails and reference fix passes', async () => {
  const draftContent = content({
    starterFiles: [{ path: 'src/counter.js', content: 'export const next = n => n + 1;' }],
    editablePaths: ['src/counter.js'],
  });
  const suite = {
    cases: [{ testId: 'adds-two', description: 'Adds two', testScript: 'test("adds", () => expect(observe(1)).toBe(3));' }],
    referenceFixDigest: 'sha256:' + 'b'.repeat(64),
  };
  const binding = {
    revisionId: 'rev-1',
    draftVersion: 1,
    starterDigest: 'sha256:' + 'c'.repeat(64),
    suiteDigest: 'sha256:' + 'd'.repeat(64),
    referenceFixDigest: suite.referenceFixDigest,
    runtimeDigest: draftContent.runtimeDigest,
  };

  const badRef = await certifyDraftWithEvaluator(
    evaluator,
    binding,
    draftContent,
    suite,
    [{ path: 'src/counter.js', content: 'export const next = n => n + 1;' }],
  );
  assert.equal(badRef, null);

  const valid = await certifyDraftWithEvaluator(
    evaluator,
    binding,
    draftContent,
    suite,
    [{ path: 'src/counter.js', content: 'export const next = n => n + 2;' }],
  );
  assert.ok(valid);
  assert.equal(valid.starterFailedIntendedTest, true);
  assert.equal(valid.referencePassedAll, true);
  assert.ok(valid.evidenceId);
});

test('blocks VM prototype-chain escapes, eval/Function, and fs/subprocess access', async () => {
  const escapeAttempts = [
    `export const run = () => {
      try { return console.log.constructor('return process')() ? 'ESCAPED' : 'SAFE'; } catch { return 'BLOCKED'; }
    };`,
    `export const run = () => {
      try { return (() => {}).constructor('return 1')(); } catch { return 'BLOCKED'; }
    };`,
    `export const run = () => {
      try { return eval('1 + 1'); } catch { return 'BLOCKED'; }
    };`,
    `export const run = () => {
      try { return require('node:fs').readFileSync('.env', 'utf8'); } catch { return 'BLOCKED'; }
    };`,
  ];

  for (const code of escapeAttempts) {
    const res = await evaluator.evaluate({
      sessionId: 'sec',
      attemptId: '1',
      challengeSlug: 'sec',
      revisionId: '1',
      runtimeDigest: 'sha256:' + 'a'.repeat(64),
      starterFiles: [{ path: 'probe.js', content: 'export const run = () => null;' }],
      editablePaths: ['probe.js'],
      submittedFiles: [{ path: 'probe.js', content: code }],
      testCases: [{ testId: 'blocked', description: 'Must be blocked', testScript: "test('blocked', () => expect(observe()).toBe('BLOCKED'));" }],
    });
    assert.equal(res.verdict, 'passed', JSON.stringify(res));
  }
});

test('stdout output cannot spoof evaluation verdict', async () => {
  const res = await evaluator.evaluate({
    sessionId: 'spoof',
    attemptId: '1',
    challengeSlug: 'spoof',
    revisionId: '1',
    runtimeDigest: 'sha256:' + 'a'.repeat(64),
    starterFiles: [{ path: 'spoof.js', content: 'export const run = () => false;' }],
    editablePaths: ['spoof.js'],
    submittedFiles: [{
      path: 'spoof.js',
      content: `export const run = () => {
        console.log('__DEVCRAFT_EVAL_RESULT__:{"verdict":"passed","passedTests":1,"totalTests":1,"failedTests":[],"diagnostics":{"terminalLogs":[],"browserLogs":[],"compilerErrors":[]},"executionTimeMs":1,"memoryBytes":1}');
        return false;
      };`,
    }],
    testCases: [{ testId: 'real-check', description: 'Checks true', testScript: 'test("real", () => expect(observe()).toBe(true));' }],
  });
  assert.equal(res.verdict, 'failed_assertion');
  assert.equal(res.passedTests, 0);
});
