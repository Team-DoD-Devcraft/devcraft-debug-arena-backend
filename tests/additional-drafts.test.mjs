import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { additionalDraftSpecs } from '../scripts/additional-draft-specs.mjs';
import { localChallengeDrafts } from '../scripts/production-challenges.mjs';

// Execute only repository-owned fixtures. This content check issues no certification evidence.
async function checkCases(file, cases) {
  const source = Buffer.from(file.content).toString('base64');
  const { default: observe } = await import('data:text/javascript;base64,' + source);
  const failures = [];
  for (const item of cases) {
    const tests = [];
    runInNewContext(item.testScript, {
      test: (_name, fn) => tests.push(fn), observe,
      expect: actual => ({ toEqual: expected => assert.deepEqual(structuredClone(actual), structuredClone(expected)) }),
    });
    assert.equal(tests.length, 1);
    try { await tests[0](); }
    catch (err) {
      if (!(err instanceof assert.AssertionError)) throw err;
      failures.push(item.testId);
    }
  }
  return failures;
}

for (const spec of additionalDraftSpecs()) {
  test(spec.content.title + ' reproduces its diagnostic and its reference passes every case', async () => {
    const draft = localChallengeDrafts().find(row => row.slug === spec.slug);
    assert.equal(draft.content.runtimeDigest, undefined);
    assert.deepEqual(await checkCases(draft.referenceFiles[0], draft.suite.cases), []);
    const failures = await checkCases(draft.content.starterFiles[0], draft.suite.cases);
    assert.ok(failures.includes(draft.suite.cases[0].testId));
  });
}
