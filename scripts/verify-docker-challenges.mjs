import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import { localChallengeDrafts } from '../src/challenges/trusted-drafts.mjs';
import { DockerEvaluator, resolveDockerImage } from '../src/evaluator/docker-evaluator.ts';
import { trustedDraftProvider } from '../src/evaluator/certification-provider.ts';
import { DebuggingService } from '../src/arena/service.ts';
import { XPService } from '../src/progression/service.ts';
import { LeaderboardService } from '../src/leaderboard/service.ts';

const image = await resolveDockerImage(process.env.EVALUATOR_IMAGE || 'devcraft-arena-evaluator:local');
const evaluator = new DockerEvaluator({ image });
const drafts = localChallengeDrafts(image);
assert.equal(drafts.length, 9);
const replica = await MongoMemoryReplSet.create({
  binary: { version: '7.0.24', downloadDir: fileURLToPath(new URL('../.npm-cache/mongodb-binaries', import.meta.url)) },
  replSet: { count: 1, ip: '127.0.0.1' },
});
let db;
try {
  db = await mongoose.createConnection(replica.getUri('arena_disposable')).asPromise();
  const catalog = new ChallengeCatalog(db, trustedDraftProvider(evaluator, image));
  const xp = new XPService(db);
  const arena = new DebuggingService(db, evaluator, xp);
  const board = new LeaderboardService(db);
  await Promise.all([catalog.initialize(), xp.initialize(), arena.initialize(), board.initialize()]);
  for (const [index, draft] of drafts.entries()) {
    const { slug, displayOrder, content, suite, referenceFiles } = draft;
    const revision = await catalog.createLocalDraft({ slug, displayOrder, content }, suite);
    await catalog.publish(revision.id, { draftVersion: 1, catalogVersion: 0 }, 'disposable-curator');
    if (index === 0) {
      const user = 'disposable-player';
      const session = await arena.startSession(user, { slug });
      assert.equal(Date.parse(session.deadlineAt) - Date.parse(session.startedAt), content.timeLimitSeconds * 1000);
      const wrong = await arena.submitAttempt(user, session.id, { files: content.starterFiles.filter(f => content.editablePaths.includes(f.path)) });
      assert.equal(wrong.attempt.evaluationStatus, 'failed_assertion');
      assert.equal(wrong.session.livesRemaining, 2);
      const win = await arena.submitAttempt(user, session.id, { files: referenceFiles });
      assert.equal(win.session.status, 'completed');
      assert.equal(win.xpAward.amount, content.baseXP + win.attempt.receiptRemainingSeconds + 50 * win.attempt.receiptLivesRemaining);
      assert.equal((await arena.getSession(user, session.id)).xpAwarded, win.xpAward.amount);
      const nextDay = new Date(Date.now() + 86400000);
      await board.rebuild(nextDay);
      assert.equal((await board.getLeaderboard('global', user, 100, nextDay)).you?.xp, win.xpAward.amount);
      console.log('First challenge completed with two lives, persisted XP and matching leaderboard score:', win.xpAward.amount);
    }
    console.log('Docker certified', slug, suite.cases.length, 'private cases');
  }
  assert.equal((await catalog.list({})).items.length, 9);
} finally {
  await db?.close();
  await replica.stop();
}
