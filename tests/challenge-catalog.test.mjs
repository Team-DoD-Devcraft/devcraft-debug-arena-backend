import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../src/app.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { challengeModels } from '../src/challenges/models.ts';
import { identityConfig } from '../src/config/identity.ts';
import { seedLocalDrafts } from '../scripts/seed-local-drafts.mjs';
import { certifyDraftWithEvaluator } from '../src/evaluator/certification-provider.ts';
import { content, repository, hidden } from './challenge-fixtures.mjs';

let replica, db, catalog, models, server, origin, key;
const httpFetch = globalThis.fetch;
const curator = 'fixture-curator';
const config = identityConfig({ AUTH_ISSUER: 'test-issuer', AUTH_AUDIENCE: 'test-api',
  AUTH_JWKS_URL: 'https://keys.invalid/test', AUTH_ALGORITHMS: 'ES256', AUTH_ROLES_CLAIM: 'roles',
  AUTH_SCOPES_CLAIM: 'scope', AUTH_CURATOR_ROLES: 'curator', AUTH_LEARNER_ROLES: 'learner' });
const passed = expected => ({ ...expected, evidenceId: 'isolated-test', starterFailedIntendedTest: true, referencePassedAll: true });
before(async () => {
  replica = await MongoMemoryReplSet.create({ binary: { version: '7.0.24',
    downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)) },
    replSet: { count: 1, ip: '127.0.0.1', storageEngine: 'wiredTiger' } });
  db = await mongoose.createConnection(replica.getUri('catalog_test')).asPromise();
  models = challengeModels(db);
  await Promise.all(Object.values(models).map(model => model.init()));
  catalog = new ChallengeCatalog(db, async expected => passed(expected));
  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'test', alg: 'ES256' };
  globalThis.fetch = async url => { assert.equal(url, config.jwksUrl.href); return Response.json({ keys: [jwk] }); };
  const app = createApp({ frontendOrigin: 'https://client.test', nodeEnv: 'test', identity: config,
    mongoProbe: async () => {}, rateLimiter: { consume: async () => ({ count: 1, retryAfter: 60 }) },
    requestsPerMinute: 100 }, catalog);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  globalThis.fetch = httpFetch;
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  try { await db?.close(); } finally { await replica?.stop(); }
});
async function request(method, path, role = 'curator', body) {
  const headers = { 'Content-Type': 'application/json' };
  if (role) headers.Authorization = 'Bearer ' + await new SignJWT({ roles: [role] }).setProtectedHeader({ alg: 'ES256', kid: 'test' })
    .setSubject('fixture-' + role).setIssuedAt().setExpirationTime('5m').setIssuer(config.issuer).setAudience(config.audience).sign(key.privateKey);
  const response = await httpFetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const admin = '/api/v1/admin/arena';
const learner = '/api/v1/arena/challenges';
async function setup(slug, fields = {}, order = 0) {
  const draft = await catalog.create({ slug, displayOrder: order, content: content(fields) }, curator);
  await catalog.replaceTests(draft.id, { draftVersion: 1, ...hidden }, curator);
  return draft;
}
test('database enforces unique slugs and per-challenge revision numbers', async () => {
  const draft = await setup('unique');
  await assert.rejects(catalog.create({ slug: 'unique', content: content() }, curator), { code: 11000 });
  const rev = await models.Revision.findById(draft.id);
  await assert.rejects(new models.Revision({ challenge: rev.challenge, revisionNumber: 1, content: content(), curator }).save(),
    { code: 11000 });
});
test('HTTP authorization, strict inputs, scoped parser size and private suites', async () => {
  assert.equal((await request('GET', learner, null)).status, 401);
  assert.equal((await request('GET', learner, 'other')).status, 403);
  assert.equal((await request('GET', learner, 'learner')).status, 200);
  const large = { slug: 'large-files', content: content(repository(4, '😀'.repeat(16384))) };
  assert.equal((await request('POST', admin + '/challenges', 'learner', large)).status, 403);
  assert.equal((await request('POST', admin + '/challenges', 'curator', { ...large, curator: 'other' })).status, 400);
  const created = await request('POST', admin + '/challenges', 'curator', large);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await request('POST', admin + '/challenges', 'curator', large)).status, 409);
  assert.equal((await request('GET', learner + '/large-files', 'learner')).status, 404);
  const path = admin + '/revisions/' + created.body.id;
  assert.equal((await request('GET', path)).body.curator, curator);
  assert.equal((await request('POST', path + '/publish', 'curator', { draftVersion: 1, catalogVersion: 0 })).status, 422);
  assert.equal((await request('PUT', path + '/tests', 'curator', { ...hidden, draftVersion: 1 })).status, 200);
  assert.equal((await request('GET', path + '/tests')).body.cases[0].testScript, hidden.cases[0].testScript);
  assert.equal((await request('GET', path + '/tests', 'learner')).status, 403);
  assert.equal((await request('PATCH', path, 'curator', { draftVersion: 1, content: { title: 'stale' } })).status, 409);
  assert.equal((await request('PATCH', path, 'curator', { draftVersion: 2, content: { title: 'new' } })).status, 200);
  assert.equal((await request('POST', path + '/publish', 'curator',
    { draftVersion: 3, catalogVersion: 0, certification: passed({}) })).status, 400);
  assert.equal((await request('POST', path + '/publish', 'curator', { draftVersion: 3, catalogVersion: 0 })).status, 200);
  const detail = await request('GET', learner + '/large-files', 'learner');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.starterFiles.length, 4);
  for (const privateField of ['cases', 'suiteDigest', 'runtimeDigest', 'referenceFixDigest', 'certification', 'curator']) {
    assert.ok(!Object.hasOwn(detail.body, privateField));
  }
  assert.ok(!JSON.stringify(detail.body).includes(hidden.cases[0].testScript));
  assert.equal((await request('POST', admin + '/challenges/large-files/revisions', 'curator',
    { sourceRevisionId: created.body.id })).status, 201);
  assert.equal((await request('POST', path + '/retire', 'curator', { catalogVersion: 1 })).status, 200);
  assert.equal((await request('GET', learner + '/large-files', 'learner')).status, 404);
  assert.equal((await request('GET', learner + '/unknown-challenge')).status, 404);
  assert.equal((await request('POST', '/api/unknown', 'curator', large)).status, 413);
  assert.equal((await request('POST', admin + '/challenges', 'curator', { padding: 'x'.repeat(4*1024*1024) })).status, 413);
  large.content.starterFiles[0].content += 'x';
  assert.equal((await request('POST', admin + '/challenges', 'curator', large)).status, 413);
  assert.equal((await request('GET', admin + '/revisions/bad-id')).status, 400);
});
test('production catalog refuses publication without a trusted provider; stale evidence cannot be reused', async () => {
  const { id } = await setup('certification');
  const command = { draftVersion: 2, catalogVersion: 0 };
  await assert.rejects(new ChallengeCatalog(db).publish(id, command, curator), { status: 503 });
  let remembered;
  const recorder = new ChallengeCatalog(db, async expected => { remembered = passed(expected); return null; });
  await assert.rejects(recorder.publish(id, command, curator), { status: 409 });
  await catalog.edit(id, { draftVersion: 2, content: { prompt: 'changed' } }, curator);
  const stale = new ChallengeCatalog(db, async () => remembered);
  await assert.rejects(stale.publish(id, { ...command, draftVersion: 3 }, curator), { status: 409 });
  await assert.rejects(stale.detail('certification'), { status: 404 });
});
test('publication locks documents; parallel publish and delayed retire preserve the current pointer', async () => {
  const first = await setup('race');
  await catalog.publish(first.id, { draftVersion: 2, catalogVersion: 0 }, curator);
  await assert.rejects(catalog.edit(first.id, { draftVersion: 2, content: { baseXP: 1 } }, curator), { status: 409 });
  await assert.rejects(catalog.replaceTests(first.id, { draftVersion: 2, ...hidden }, curator), { status: 409 });
  const locked = await models.Revision.findById(first.id);
  locked.content.title = 'changed';
  await assert.rejects(locked.save(), { status: 409 });
  await assert.rejects(models.Revision.updateOne({ _id: first.id }, { 'content.title': 'changed' }), { status: 409 });
  const suite = await models.TestSuite.findOne({ revision: first.id });
  suite.curator = 'different';
  await assert.rejects(suite.save(), { status: 409 });
  const drafts = await Promise.all([1, 2].map(() => catalog.clone('race', { sourceRevisionId: first.id }, curator)));
  const results = await Promise.allSettled(drafts.map(draft => catalog.publish(draft.id, { draftVersion: 1, catalogVersion: 1 }, curator)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const current = await catalog.detail('race');
  await assert.rejects(catalog.retire(first.id, { catalogVersion: 2 }, curator), { status: 409 });
  assert.deepEqual((await catalog.detail('race')).revisionId, current.revisionId);
  assert.equal((await catalog.getRevision(first.id)).content.title, 'Counter bug');
});

test('suite replacement and mismatched evaluator evidence cannot authorize publication', async () => {
  const { id } = await setup('changed-suite');
  let old;
  const capture = new ChallengeCatalog(db, async expected => { old = passed(expected); return null; });
  await assert.rejects(capture.publish(id, { draftVersion: 2, catalogVersion: 0 }, curator), { status: 409 });
  await catalog.replaceTests(id, { ...hidden, draftVersion: 2, cases: [{ ...hidden.cases[0], testScript: 'revised test' }] }, curator);
  const command = { draftVersion: 3, catalogVersion: 0 };
  for (const override of [{ suiteDigest: old.suiteDigest }, { starterDigest: 'wrong' },
    { runtimeDigest: 'wrong' }, { referenceFixDigest: 'wrong' }, { starterFailedIntendedTest: false },
    { referencePassedAll: false }]) {
    const mismatch = new ChallengeCatalog(db, async expected => ({ ...passed(expected), ...override }));
    await assert.rejects(mismatch.publish(id, command, curator), { status: 409 });
  }
  const offline = new ChallengeCatalog(db, async () => { throw Error('private provider details'); });
  await assert.rejects(offline.publish(id, command, curator), { status: 503, message: 'Trusted certification unavailable' });
  await assert.rejects(catalog.detail('changed-suite'), { status: 404 });
});
test('failure after the publication pointer write rolls the transaction back', async t => {
  const first = await setup('rollback');
  await catalog.publish(first.id, { draftVersion: 2, catalogVersion: 0 }, curator);
  const next = await catalog.clone('rollback', { sourceRevisionId: first.id }, curator);
  t.mock.method(models.TestSuite.prototype, 'save', async () => { throw Error('fixture write failure'); });
  await assert.rejects(catalog.publish(next.id, { draftVersion: 1, catalogVersion: 1 }, curator));
  assert.equal(String((await catalog.detail('rollback')).revisionId), first.id);
  assert.equal((await catalog.getRevision(next.id)).publishedAt, null);
});
test('catalog filters, deterministic cursor ties, bounds, and lean card projections', async () => {
  for (const [slug, difficulty, seconds, tech] of [['page-b','Advanced',120,'Node.js'],['page-a','Advanced',120,'Node.js'],
    ['page-c','Intermediate',180,'Node.js'],['page-d','Advanced',120,'React']]) {
    const draft = await setup(slug, { difficulty, timeLimitSeconds: seconds, technology: tech }, 10);
    await catalog.publish(draft.id, { draftVersion: 2, catalogVersion: 0 }, curator);
  }
  const filters = { difficulty: 'Advanced', tech: 'Node.js', limit: '1' };
  const page = await catalog.list(filters);
  assert.equal(page.items[0].slug, 'page-a');
  assert.ok(!Object.hasOwn(page.items[0], 'starterFiles'));
  assert.ok(!JSON.stringify(page).includes('testScript'));
  const next = await catalog.list({ ...filters, cursor: page.nextCursor });
  assert.equal(next.items[0].slug, 'page-b');
  assert.equal(next.nextCursor, null);
  assert.equal((await catalog.list({ tech: 'other' })).items.length, 0);
  for (const query of [{ limit: '101' }, { cursor: 'bad' }, { cursor: page.nextCursor, tech: 'React' },
    { difficulty: 'unknown' }, { sort: 'arbitrary' }]) await assert.rejects(catalog.list(query), { status: 400 });
});

test('local seeding inserts only unpublished drafts and repeat apply preserves each record', async () => {
  const target = db.useDb('devcraft_debug_arena');
  await assert.rejects(seedLocalDrafts(db, true), /Unexpected database/);
  const preview = await seedLocalDrafts(target, false);
  assert.equal(preview.rows.length, 9);
  assert.ok(preview.rows.every(row => row.action === 'would insert'));
  const seeded = await seedLocalDrafts(target, true);
  assert.equal(seeded.rows.length, 9);
  const seededModels = challengeModels(target);
  const localCatalog = new ChallengeCatalog(target, () => assert.fail('unexpected certification lookup'));
  const ids = [];
  for (const row of seeded.rows) {
    assert.equal(row.action, 'inserted');
    assert.equal(row.sealed, false);
    assert.equal(row.currentPublishedRevision, null);
    assert.equal(row.publishedAt, null);
    assert.equal(row.certified, false);
    const revision = await seededModels.Revision.findById(row.revisionId).lean();
    assert.equal(Object.hasOwn(revision.content, 'runtimeDigest'), false);
    await assert.rejects(localCatalog.detail(row.slug), { status: 404 });
    await assert.rejects(localCatalog.publish(String(row.revisionId), { draftVersion: 1, catalogVersion: 0 }, curator),
      /Invalid runtimeDigest/);
    assert.equal(await certifyDraftWithEvaluator({ evaluate: () => assert.fail('unexpected evaluation') },
      {}, revision.content, hidden, []), null);
    ids.push(String(row.revisionId));
  }
  assert.deepEqual((await localCatalog.list({})).items, []);
  const snapshot = async () => Promise.all(Object.values(seededModels).map(model =>
    model.find().sort('_id').select('_id updatedAt').lean()));
  const before = await snapshot();
  const repeat = await seedLocalDrafts(target, true);
  assert.ok(repeat.rows.every(row => row.action === 'existing'));
  assert.deepEqual(repeat.rows.map(row => String(row.revisionId)), ids);
  assert.deepEqual(await snapshot(), before);
  const draft = await localCatalog.getRevision(ids[0]);
  assert.equal((await request('POST', admin + '/challenges', 'curator', { slug: 'unpinned', content: draft.content })).status, 422);
  await assert.rejects(localCatalog.edit(ids[0], { draftVersion: 1, content: { runtimeDigest: 'invalid' } }, curator),
    /Invalid runtimeDigest/);
  await localCatalog.edit(ids[0], { draftVersion: 1, content: { runtimeDigest: content().runtimeDigest } }, curator);
  const pinned = await localCatalog.getRevision(ids[0]);
  assert.equal(pinned.draftVersion, 2);
  assert.equal(pinned.publishedAt, null);
  assert.equal(pinned.content.runtimeDigest, content().runtimeDigest);
});

test('draft preview is a scoped, read-only development capability', async () => {
  const target = db.useDb('devcraft_debug_arena');
  const local = new ChallengeCatalog(target);
  await seedLocalDrafts(target, true);
  const secret = randomBytes(32).toString('hex');
  for (const [mode, token] of [['staging', secret], ['production', secret], ['development', undefined], ['development', secret]]) {
    const app = createApp({ nodeEnv: mode, frontendOrigin: 'http://127.0.0.1:5173',
      db: target, identity: config, requestsPerMinute: 100, rateLimiter: { consume: async () => ({ count: 1, retryAfter: 60 }) },
      localDraftPreviewToken: token }, local);
    const listener = app.listen(0, '127.0.0.1');
    try {
      await once(listener, 'listening');
      const endpoint = 'http://127.0.0.1:' + listener.address().port + '/api/v1/local/arena/drafts';
      const headers = { Authorization: 'Bearer ' + secret };
      if (mode !== 'development' || !token) {
        assert.equal((await httpFetch(endpoint, { headers })).status, 404);
        continue;
      }
      assert.equal((await httpFetch(endpoint)).status, 401);
      assert.equal((await httpFetch(endpoint, { headers: { ...headers, Origin: 'http://other.invalid' } })).status, 403);
      assert.equal((await httpFetch(endpoint, { method: 'POST', headers })).status, 404);
      const result = await httpFetch(endpoint, { headers });
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      const { items } = await result.json();
      assert.equal(items.length, 9);
      for (const row of items) {
        assert.equal(row.status, 'draft');
        assert.deepEqual(Object.keys(row).sort(), ['slug', 'displayOrder', 'revisionId', 'revisionNumber', 'title',
          'technology', 'difficulty', 'description', 'timeLimitSeconds', 'baseXP', 'prompt', 'expectedBehavior', 'status'].sort());
      }
      assert.equal((await httpFetch(endpoint.replace('/local/arena/drafts', '/arena/challenges'), { headers })).status, 401);
    } finally {
      await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
    }
  }
});
