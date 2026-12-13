import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { durations, parseContent, parseSuite } from '../src/challenges/validation.ts';
import { binding, suiteDigest } from '../src/challenges/certification.ts';
import { challengeModels } from '../src/challenges/models.ts';
import { content, repository, hidden, sha } from './challenge-fixtures.mjs';

for (const [difficulty, timeLimitSeconds] of Object.entries(durations)) {
  test('tier consistency for ' + difficulty, () => {
    assert.equal(parseContent(content({ difficulty, timeLimitSeconds })).timeLimitSeconds, timeLimitSeconds);
    assert.throws(() => parseContent(content({ difficulty, timeLimitSeconds: 480 })), { status: 422 });
  });
}
test('manifest file count and content limits apply to decoded UTF-8', () => {
  parseContent(content(repository(32, '')));
  assert.throws(() => parseContent(content(repository(33, ''))));
  const boundary = '😀'.repeat(16384);
  parseContent(content(repository(4, boundary)));
  assert.throws(() => parseContent(content(repository(1, boundary + 'a'))), { status: 413 });
  const files = repository(4, boundary);
  files.starterFiles.push({ path: 'extra.css', content: 'x' });
  files.editablePaths.push('extra.css');
  assert.throws(() => parseContent(content(files)), { status: 413 });
  assert.throws(() => parseContent(content(repository(1, '\udc00'))), { status: 422 });
});

test('rejects traversal, noncanonical, absolute, duplicate and unsupported paths', () => {
  for (const path of ['/x.js', 'C:/x.js', '../x.js', 'a/../x.js', 'a//x.js', 'a/./x.js',
    'a\\x.js', 'x.ts', 'CON.js', '%2e%2e/x.js', 'a\0.js']) {
    assert.throws(() => parseContent(content({ starterFiles: [{ path, content: '' }], editablePaths: [path] })));
  }
  const paths = { starterFiles: [{ path: 'a.js', content: '' }, { path: 'A.js', content: '' }], editablePaths: ['a.js'] };
  assert.throws(() => parseContent(content(paths)));
  assert.throws(() => parseContent(content({ editablePaths: ['missing.js'] })));
  assert.throws(() => parseContent(content({ editablePaths: ['src/counter.js', 'src/counter.js'] })));
});
test('required content, integer XP, digest and bounded public diagnostics', () => {
  for (const fields of [{ title: '' }, { baseXP: -1 }, { baseXP: 1.5 }, { baseXP: '100' },
    { expectedBehavior: [] }, { terminalLogs: Array(33).fill('line') }, { browserLogs: ['x'.repeat(1025)] },
    { runtimeDigest: 'latest' }, { certification: true }, { curator: 'forged' }]) {
    assert.throws(() => parseContent(content(fields)));
  }
});
test('hidden suite must be nonempty, unique, bounded and reference-pinned', () => {
  for (const input of [{ ...hidden, cases: [] }, { ...hidden, cases: [...hidden.cases, ...hidden.cases] },
    { ...hidden, referenceFixDigest: 'main' }, { ...hidden, cases: [{ ...hidden.cases[0], testScript: '' }] },
    { ...hidden, certified: true }]) assert.throws(() => parseSuite(input));
});
test('certification binds each of the four digests and the exact draft version', () => {
  const original = binding('id', 1, content(), hidden);
  const alternatives = [binding('id', 2, content(), hidden), binding('id', 1, content(repository(1, 'new')), hidden),
    binding('id', 1, content({ runtimeDigest: hidden.referenceFixDigest }), hidden),
    binding('id', 1, content(), { ...hidden, referenceFixDigest: sha }),
    binding('id', 1, content(), { ...hidden, cases: [{ ...hidden.cases[0], testScript: 'changed' }] })];
  for (const other of alternatives) assert.notDeepEqual(other, original);
});
test('Mongoose validates revision and private suite independently of HTTP', async () => {
  const db = mongoose.createConnection();
  try {
    const { Challenge, Revision, TestSuite } = challengeModels(db);
    const challenge = new Challenge({ slug: 'catalog', displayOrder: 1, catalogCurator: 'editor' });
    await challenge.validate();
    const revision = new Revision({ challenge: challenge._id, revisionNumber: 1, curator: 'editor', content: content() });
    await revision.validate();
    revision.content.timeLimitSeconds = 480;
    await assert.rejects(revision.validate());
    const suite = new TestSuite({ revision: revision._id, ...hidden, suiteDigest: suiteDigest(hidden), curator: 'editor' });
    await suite.validate();
    suite.cases = [];
    await assert.rejects(suite.validate());
    challenge.slug = 'Invalid slug';
    await assert.rejects(challenge.validate());
  } finally { await db.close(); }
});
