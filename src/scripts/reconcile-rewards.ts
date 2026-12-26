import dotenv from 'dotenv';
import mongoose, { type Connection } from 'mongoose';
import { arenaModels } from '../arena/models.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { progressionModels } from '../progression/models.js';

export interface ReconcileSummary {
  dryRun: boolean;
  pairsScanned: number;
  created: number;
  skipped: number;
  claimedCount: number;
  exhaustedCount: number;
  availableCount: number;
  ambiguousCount: number;
}

export async function reconcileHistoricalRewards(
  db: Connection,
  options: { apply?: boolean } = {},
): Promise<ReconcileSummary> {
  const apply = options.apply === true;
  const arena = arenaModels(db);
  const progression = progressionModels(db);

  const [solves, sessions, arenaXpEvents] = await Promise.all([
    progression.ChallengeSolve.find().lean(),
    arena.DebugSession.find().lean(),
    progression.XPEvent.find({ sourceType: 'debug_arena', challengeId: { $ne: null } }).lean(),
  ]);

  const solveMap = new Map<string, (typeof solves)[number]>();
  for (const s of solves) {
    solveMap.set(`${s.userId}:${String(s.challengeId)}`, s);
  }

  const xpEventMap = new Map<string, (typeof arenaXpEvents)[number]>();
  for (const ev of arenaXpEvents) {
    if (ev.challengeId) {
      xpEventMap.set(`${ev.userId}:${String(ev.challengeId)}`, ev);
    }
  }

  const pairMap = new Map<
    string,
    {
      userId: string;
      challengeId: (typeof sessions)[number]['challengeId'];
      challengeSlug: string;
      sessions: Array<(typeof sessions)[number]>;
    }
  >();

  for (const s of solves) {
    const key = `${s.userId}:${String(s.challengeId)}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, {
        userId: s.userId,
        challengeId: s.challengeId,
        challengeSlug: s.challengeSlug,
        sessions: [],
      });
    }
  }
  for (const ev of arenaXpEvents) {
    if (!ev.challengeId) continue;
    const key = `${ev.userId}:${String(ev.challengeId)}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, {
        userId: ev.userId,
        challengeId: ev.challengeId,
        challengeSlug: ev.challengeSlug ?? 'unknown',
        sessions: [],
      });
    }
  }
  for (const sess of sessions) {
    const key = `${sess.userId}:${String(sess.challengeId)}`;
    let entry = pairMap.get(key);
    if (!entry) {
      entry = {
        userId: sess.userId,
        challengeId: sess.challengeId,
        challengeSlug: sess.challengeSlug,
        sessions: [],
      };
      pairMap.set(key, entry);
    }
    entry.sessions.push(sess);
  }

  let created = 0;
  let skipped = 0;
  let claimedCount = 0;
  let exhaustedCount = 0;
  let availableCount = 0;
  let ambiguousCount = 0;

  for (const [key, pair] of pairMap.entries()) {
    const existing = await arena.ChallengeRewardState.findOne({
      userId: pair.userId,
      challengeId: pair.challengeId,
    }).lean();
    if (existing) {
      skipped += 1;
      continue;
    }

    const solve = solveMap.get(key);
    const xpEvent = xpEventMap.get(key);
    const completedSession = pair.sessions.find(s => s.status === 'completed');

    if (solve || xpEvent || completedSession) {
      // If an XP event or completed session exists without a ChallengeSolve, record as claimed
      // (preventing duplicate XP) and count it as ambiguous for manual review if solve is missing.
      if (!solve && !xpEvent && completedSession) {
        ambiguousCount += 1;
      }
      claimedCount += 1;
      if (apply) {
        await arena.ChallengeRewardState.updateOne(
          { userId: pair.userId, challengeId: pair.challengeId },
          {
            $setOnInsert: {
              userId: pair.userId,
              challengeId: pair.challengeId,
              challengeSlug: pair.challengeSlug,
              rewardStatus: 'claimed',
              remainingLives: 3,
              claimedAt: solve?.firstSolvedAt ?? xpEvent?.awardedAt ?? completedSession?.settledAt ?? new Date(),
              winningSessionId: solve?.firstSessionId ?? completedSession?._id ?? null,
              xpEventId: xpEvent?._id ?? null,
            },
          },
          { upsert: true },
        );
        created += 1;
      }
      continue;
    }

    const sessionIds = pair.sessions.map(s => s._id);
    const hasNoLivesSession = pair.sessions.some(s => s.status === 'no_lives');
    const failedAttempts = sessionIds.length
      ? await arena.DebugAttempt.countDocuments({
          sessionId: { $in: sessionIds },
          evaluationStatus: { $in: ['failed_assertion', 'failed_compile', 'failed_resource_limit'] },
        })
      : 0;
    const remainingLives = hasNoLivesSession ? 0 : Math.max(0, 3 - failedAttempts);
    const rewardStatus = remainingLives === 0 ? 'exhausted' : 'available';
    if (rewardStatus === 'exhausted') exhaustedCount += 1;
    else availableCount += 1;

    if (apply) {
      await arena.ChallengeRewardState.updateOne(
        { userId: pair.userId, challengeId: pair.challengeId },
        {
          $setOnInsert: {
            userId: pair.userId,
            challengeId: pair.challengeId,
            challengeSlug: pair.challengeSlug,
            rewardStatus,
            remainingLives,
            ...(rewardStatus === 'exhausted' ? { exhaustedAt: new Date() } : {}),
          },
        },
        { upsert: true },
      );
      created += 1;
    }
  }

  return {
    dryRun: !apply,
    pairsScanned: pairMap.size,
    created,
    skipped,
    claimedCount,
    exhaustedCount,
    availableCount,
    ambiguousCount,
  };
}

const isCli =
  process.argv[1]?.endsWith('reconcile-rewards.ts') ||
  process.argv[1]?.endsWith('reconcile-rewards.js');
if (isCli) {
  const apply = process.argv.includes('--apply');
  const envArg = process.argv.find(a => a.startsWith('--env-file='))?.slice('--env-file='.length) ?? '.env';
  const parsedEnv = dotenv.config({ path: envArg, processEnv: {}, override: true, quiet: true });
  if (parsedEnv.error) {
    throw new Error(`Unable to read Arena env file: ${envArg}`);
  }
  const uri = parsedEnv.parsed?.MONGO_URI?.trim();
  if (!uri) {
    throw new Error('Missing MONGO_URI environment variable in Arena env file');
  }
  if (!apply) {
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
  }
  const dbName = await connectDatabase(uri, { autoIndex: apply, autoCreate: apply });
  try {
    const summary = await reconcileHistoricalRewards(mongoose.connection, { apply });
    console.log(JSON.stringify({ database: dbName, ...summary }));
  } finally {
    await disconnectDatabase();
  }
}
