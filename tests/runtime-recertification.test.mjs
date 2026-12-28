import test from 'node:test';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { challengeModels } from '../src/challenges/models.ts';
import { localChallengeDrafts } from '../src/challenges/trusted-drafts.mjs';
import { IsolatedProcessEvaluator } from '../src/evaluator/sandbox.ts';
import { trustedDraftProvider } from '../src/evaluator/certification-provider.ts';
import { newRuntime, oldRuntime, recertifyPublished } from '../src/challenges/recertify.ts';

test('atomic recertification, partial failure, retry and immutable history', async () => {
  const replica = await MongoMemoryReplSet.create({ binary: { version: '7.0.24',
    downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)) },
    replSet: { count: 1, ip: '127.0.0.1' } });
  let db;
  try {
    db = await mongoose.createConnection(replica.getUri('devcraft_debug_arena')).asPromise();
    const sandbox = new IsolatedProcessEvaluator({ timeoutMs: 3000 });
    let rejectReferenceFor;
    const runs = [];
    const evaluator = { evaluate: async request => {
      runs.push([request.runtimeDigest, request.attemptId]);
      // Simulate a bad reference result using a real evaluation of the unchanged starter.
      if (request.attemptId === 'reference' && request.starterFiles[0].content === rejectReferenceFor) {
        return sandbox.evaluate({ ...request, submittedFiles: request.starterFiles.filter(f => request.editablePaths.includes(f.path)) });
      }
      return sandbox.evaluate(request);
    } };
    const original = new ChallengeCatalog(db, trustedDraftProvider(evaluator, oldRuntime));
    const catalog = new ChallengeCatalog(db, trustedDraftProvider(evaluator, newRuntime));
    await catalog.initialize();
    const models = challengeModels(db);
    const drafts = localChallengeDrafts(oldRuntime).slice(0, 2);
    const ids = [];
    for (const [index, draft] of drafts.entries()) {
      const revision = await original.create({ slug: draft.slug, content: draft.content, displayOrder: index }, 'fixture', draft.suite);
      await original.publish(revision.id, { catalogVersion: 0, draftVersion: 1 }, 'fixture');
      ids.push(new mongoose.Types.ObjectId(revision.id));
    }
    const revisions = await models.Revision.find().sort('revisionNumber').lean();
    const suites = await models.TestSuite.find().lean();
    const protectedCollections = ['debug_sessions','debug_attempts','xp_events','challenge_solves',
      'challenge_reward_states','leaderboard_publications'];
    const snapshots = [];
    for (const name of protectedCollections) {
      await db.collection(name).insertOne({ revisionId: ids[0], status: 'active', amount: 175 });
      snapshots.push(await db.collection(name).find().toArray());
    }
    const messages = [];
    const run = apply => recertifyPublished(db, catalog, apply, message => messages.push(message));
    await assert.rejects(recertifyPublished(db.useDb('wrong'), catalog, true, () => {}), /Unexpected database/);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/challenges/recertify.ts'], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGO_URI: replica.getUri('devcraft_debug_arena'),
        EVALUATOR_RUNTIME_DIGEST: newRuntime }, timeout: 15000, windowsHide: true,
    });
    assert.equal(stdout.match(/requires certification/g)?.length, 2);
    await run(false);
    assert.equal(await models.Revision.countDocuments(), 2);
    assert.equal(runs.length, 4);
    rejectReferenceFor = drafts[1].content.starterFiles[0].content;
    await assert.rejects(run(true), /certification/);
    assert.equal(await models.Revision.countDocuments(), 3);
    assert.equal((await catalog.detail(drafts[1].slug)).revisionId.toString(), ids[1].toString());
    rejectReferenceFor = undefined;
    const source = await catalog.getRevision(ids[1].toString());
    const compete = () => catalog.recertify(source.slug, source.id, source.catalogVersion, oldRuntime, newRuntime);
    const contenders = await Promise.allSettled([compete(), compete()]);
    assert.equal(contenders.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(contenders.find(result => result.status === 'rejected').reason.message, /conflict/);
    await run(true);
    const calls = runs.length;
    await run(true);
    assert.equal(runs.length, calls);
    assert.equal(await models.Revision.countDocuments(), 4);
    assert.equal(await models.TestSuite.countDocuments(), 4);
    assert.equal(await models.Challenge.countDocuments(), 2);
    for (const old of revisions) {
      assert.deepEqual(await models.Revision.findById(old._id).lean(), old);
      const challenge = await models.Challenge.findById(old.challenge);
      const current = await models.Revision.findById(challenge.currentPublishedRevision).lean();
      assert.deepEqual(current.content, { ...old.content, runtimeDigest: newRuntime });
      assert.equal(current.certification.runtimeDigest, newRuntime);
      const suite = suites.find(s => s.revision.equals(old._id));
      assert.ok(isDeepStrictEqual(await models.TestSuite.findById(suite._id).lean(), suite));
      const cloned = await models.TestSuite.findOne({revision: current._id}).lean();
      assert.ok(isDeepStrictEqual(cloned.cases, suite.cases));
      assert.equal(cloned.referenceFixDigest, suite.referenceFixDigest);
      await assert.rejects(catalog.recertify(challenge.slug, old._id.toString(), 1, oldRuntime, newRuntime), /conflict/);
      assert.equal(challenge.lastRevision, 2);
    }
    assert.ok(messages.at(-3).includes(ids[0].toString()));
    for (const [index, name] of protectedCollections.entries()) {
      assert.deepEqual(await db.collection(name).find().toArray(), snapshots[index]);
    }
  } finally {
    try { await db?.close(); } finally { await replica.stop(); }
  }
});
