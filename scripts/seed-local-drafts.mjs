import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parse } from 'dotenv';
import mongoose from 'mongoose';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { challengeModels } from '../src/challenges/models.ts';
import { localChallengeDrafts } from './production-challenges.mjs';

const target = 'devcraft_debug_arena';

export async function seedLocalDrafts(db, apply, runtimeDigest) {
  if (db.name !== target) throw Error('Unexpected database');
  const { Challenge, Revision, TestSuite } = challengeModels(db);
  const catalog = new ChallengeCatalog(db);
  const drafts = localChallengeDrafts(runtimeDigest);
  if (apply) {
    await Challenge.createIndexes();
    await Revision.createIndexes();
    await TestSuite.createIndexes();
  }
  const rows = [];
  for (const { slug, displayOrder, content, suite: privateSuite } of drafts) {
    let challenge = await Challenge.findOne({ slug }).select('_id currentPublishedRevision').lean();
    let action = 'existing';
    if (!challenge && apply) {
      try {
        await catalog.createLocalDraft({ slug, displayOrder, content }, privateSuite);
        action = 'inserted';
      } catch (error) {
        if (error.code !== 11000 || error.keyPattern?.slug !== 1) throw error;
      }
      challenge = await Challenge.findOne({ slug }).select('_id currentPublishedRevision').lean().orFail();
    }
    if (!challenge) {
      rows.push({ slug, title: content.title, action: 'would insert' });
      continue;
    }
    const revision = await Revision.findOne({ challenge: challenge._id, revisionNumber: 1 })
      .select('content.title content.runtimeDigest publishedAt certification.evidenceId').lean();
    const suite = revision && await TestSuite.findOne({ revision: revision._id }).select('_id sealed').lean();
    rows.push({ slug, action, title: revision?.content.title, challengeId: challenge._id, revisionId: revision?._id,
      suiteId: suite?._id, sealed: suite?.sealed, publishedAt: revision?.publishedAt,
      runtimePinned: Boolean(revision?.content.runtimeDigest), certified: Boolean(revision?.certification?.evidenceId), currentPublishedRevision: challenge.currentPublishedRevision });
  }
  return { database: db.name, collections: [Challenge, Revision, TestSuite].map(model => model.collection.name), rows };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !['--apply', '--preview'].includes(args[0]))) {
    throw Error('Use --preview or --apply');
  }
  const env = parse(await readFile(new URL('../.env', import.meta.url)));
  const db = mongoose.createConnection();
  try {
    await db.openUri(env.MONGO_URI, { autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 15000 });
    const pinned = env.EVALUATOR_IMAGE?.match(/@(sha256:[0-9a-f]{64})$/)?.[1];
    const result = await seedLocalDrafts(db, args[0] === '--apply', env.CHALLENGE_RUNTIME_DIGEST || pinned);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await db.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    const safe = ['Unexpected database', 'Use --preview or --apply'];
    console.error(safe.includes(error.message) ? error.message : 'Seed failed. Check local configuration, connectivity and database permissions.');
    process.exitCode = 1;
  });
}
