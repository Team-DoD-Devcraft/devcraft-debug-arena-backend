import assert from 'node:assert/strict';

const origin = (process.env.ARENA_API_ORIGIN || 'http://localhost:5003').replace(/\/+$/, '');
const token = process.env.CURATOR_TOKEN?.trim();
const runtimeDigest = process.env.EVALUATOR_RUNTIME_DIGEST?.trim()
  || 'sha256:bbaaa122bfefaa6522a870a1f3a90e6e970e89efe489acb974bac870387c7118';

if (!token) {
  throw new Error('Set CURATOR_TOKEN to a short-lived central curator JWT.');
}
if (!/^sha256:[a-f0-9]{64}$/.test(runtimeDigest)) {
  throw new Error('EVALUATOR_RUNTIME_DIGEST must be a sha256:<64-hex> digest.');
}

const targets = [
  { slug: 'react-counter-bug', revisionId: '6b23f70afc214830a9f5f945' },
  { slug: 'missing-effect-dependency', revisionId: '6b23f70bfc214830a9f5f948' },
  { slug: 'api-response-handling', revisionId: '6b23f70cfc214830a9f5f94b' },
  { slug: 'rate-limit-window-bug', revisionId: '6b23f70dfc214830a9f5f94e' },
  { slug: 'incorrect-array-filtering', revisionId: '6b240b74363f63d52226d950' },
  { slug: 'incorrect-loop-condition', revisionId: '6b240b75363f63d52226d953' },
  { slug: 'async-await-bug', revisionId: '6b240b76363f63d52226d956' },
  { slug: 'race-condition', revisionId: '6b240b77363f63d52226d959' },
  { slug: 'incorrect-state-management', revisionId: '6b240b78363f63d52226d95c' },
];

async function api(path, method, body) {
  const res = await fetch(origin + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, body: payload };
}

for (const item of targets) {
  const rev = await api(`/api/v1/admin/arena/revisions/${item.revisionId}`, 'GET');
  assert.equal(rev.status, 200, `Failed to read ${item.slug}: ${JSON.stringify(rev.body)}`);

  if (rev.body.isCurrent) {
    console.log(`Already published: ${item.slug} (${item.revisionId})`);
    continue;
  }

  let draftVersion = rev.body.draftVersion;
  if (rev.body.content?.runtimeDigest !== runtimeDigest) {
    const patched = await api(`/api/v1/admin/arena/revisions/${item.revisionId}`, 'PATCH', {
      draftVersion,
      content: { runtimeDigest },
    });
    assert.equal(patched.status, 200, `Failed to patch runtimeDigest for ${item.slug}: ${JSON.stringify(patched.body)}`);
    draftVersion = patched.body.draftVersion;
  }

  const published = await api(`/api/v1/admin/arena/revisions/${item.revisionId}/publish`, 'POST', {
    draftVersion,
    catalogVersion: rev.body.catalogVersion,
  });
  assert.equal(published.status, 200, `Failed to publish ${item.slug}: ${JSON.stringify(published.body)}`);
  console.log(`Certified & published: ${item.slug} (${item.revisionId}) -> catalogVersion ${published.body.catalogVersion}`);
}
