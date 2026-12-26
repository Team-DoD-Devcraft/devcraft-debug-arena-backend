import { randomUUID } from 'node:crypto';
import type { ClientSession, Connection } from 'mongoose';
import { ChallengeError } from '../challenges/validation.js';
import { progressionModels } from '../progression/models.js';
import { POLICY_VERSION } from '../progression/service.js';
import { DAILY_LEADERBOARD_LOCK, leaderboardModels, type TierName } from './models.js';
import {
  dailyScheduleWindow,
  parseWeekKey,
  utcDayKey,
  utcDayRange,
  utcMonthKey,
  utcMonthRange,
  utcWeekWindow,
} from './periods.js';

export const LEADERBOARD_PERIODS = ['global', 'daily', 'weekly', 'monthly', 'badges'] as const;
export type LeaderboardPeriod = (typeof LEADERBOARD_PERIODS)[number];

export interface LeaderboardScheduleConfig {
  timeZone: string;
  hour: number;
  minute: number;
}

export const DEFAULT_LEADERBOARD_SCHEDULE: LeaderboardScheduleConfig = {
  timeZone: 'Asia/Colombo',
  hour: 0,
  minute: 0,
};

export interface LeaderboardEntryDTO {
  rank: number;
  userId: string;
  displayName: string;
  score: number;
  xp: number;
  badges?: number;
}

export interface LeaderboardResponse {
  period: LeaderboardPeriod;
  periodKey: string;
  entries: LeaderboardEntryDTO[];
  you: { rank: number; score: number; xp: number } | null;
  totalEligible: number;
  stale: boolean;
  asOf: string;
  lastUpdatedAt: string | null;
  nextUpdateAt: string;
  cutoffAt: string | null;
  scheduleTimezone: string;
  updateIntervalHours: number;
}

export interface PublishResult {
  published: boolean;
  reason?: 'locked' | 'already_published';
  publicationId?: string;
  generation?: number;
  eligibleCount?: number;
  cutoffAt?: string;
  publishedAt?: string;
  nextUpdateAt?: string;
}

function publicLearnerName(profile: { username?: string | null; displayName?: string | null }): string {
  const uname = typeof profile.username === 'string' ? profile.username.trim() : '';
  if (uname) return uname;
  const dname = typeof profile.displayName === 'string' ? profile.displayName.trim() : '';
  if (dname && !/^[a-f0-9]{24}$/i.test(dname) && !dname.includes('@')) {
    return dname;
  }
  return 'Learner';
}

function assignRanksAndTiers(
  rows: Array<{ userId: string; displayName: string; xp: number }>,
  eligiblePopulation: number,
) {
  const sorted = [...rows].sort((a, b) => {
    if (b.xp !== a.xp) return b.xp - a.xp;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });

  const top10Seats = Math.ceil(0.10 * eligiblePopulation);
  const top25Seats = Math.ceil(0.25 * eligiblePopulation);

  let currentRank = 0;
  let lastScore: number | null = null;

  const entries = sorted.map((row, idx) => {
    if (lastScore === null || row.xp < lastScore) {
      currentRank = idx + 1;
      lastScore = row.xp;
    }
    let tier: TierName;
    if (row.xp <= 0) {
      tier = 'none';
    } else if (currentRank <= top10Seats) {
      tier = 'top_10';
    } else if (currentRank <= top25Seats) {
      tier = 'top_25';
    } else {
      tier = 'participant';
    }
    return {
      userId: row.userId,
      displayName: row.displayName,
      xp: row.xp,
      rank: currentRank,
      tier,
    };
  });

  return { top10Seats, top25Seats, entries };
}

export class LeaderboardService {
  private readonly models;
  private readonly progression;

  constructor(
    private readonly db: Connection,
    private readonly schedule: LeaderboardScheduleConfig = DEFAULT_LEADERBOARD_SCHEDULE,
  ) {
    this.models = leaderboardModels(db);
    this.progression = progressionModels(db);
  }

  async initialize(): Promise<void> {
    try {
      await Promise.all(Object.values(this.models).map(model => model.init()));
      await this.models.SchedulerLock.updateOne(
        { lockKey: DAILY_LEADERBOARD_LOCK },
        { $setOnInsert: { ownerId: 'unclaimed', lockedUntil: new Date(0) } },
        { upsert: true, timestamps: false },
      );
    } catch {
      throw new Error('Leaderboard storage initialization failed. Check collection and index permissions.');
    }
  }

  private async acquireLock(lockKey: string, ownerId: string, now: Date, ttlMs = 120_000): Promise<boolean> {
    const lockedUntil = new Date(now.getTime() + ttlMs);
    try {
      const acquired = await this.models.SchedulerLock.findOneAndUpdate(
        {
          lockKey,
          $or: [{ lockedUntil: { $lte: now } }, { ownerId }],
        },
        { $set: { ownerId, lockedUntil } },
        { upsert: true, returnDocument: 'after' },
      );
      return acquired?.ownerId === ownerId;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && (err as { code?: number }).code === 11000) {
        return false;
      }
      throw err;
    }
  }

  private async releaseLock(lockKey: string, ownerId: string): Promise<void> {
    await this.models.SchedulerLock.updateOne(
      { lockKey, ownerId },
      {
        $set: {
          lockedUntil: new Date(0),
        },
      },
    ).catch(() => {});
  }

  private async findPublishedSlot(scheduleKey: string, cutoffAt: Date, session?: ClientSession): Promise<PublishResult | null> {
    const existing = await this.models.LeaderboardPublication.findOne({
      status: 'published',
      $or: [{ scheduleKey }, { cutoffAt: { $gte: cutoffAt } }],
    }).sort({ cutoffAt: -1 }).session(session ?? null).lean();
    if (!existing) return null;
    return {
      published: false,
      reason: 'already_published',
      publicationId: existing.publicationId,
      generation: existing.generation,
      eligibleCount: existing.eligiblePopulation,
      cutoffAt: existing.cutoffAt.toISOString(),
      publishedAt: existing.publishedAt?.toISOString(),
      nextUpdateAt: existing.nextScheduledAt.toISOString(),
    };
  }

  async publishDailySnapshots(
    now = new Date(),
    options: { force?: boolean } = {},
  ): Promise<PublishResult> {
    const ownerId = randomUUID();
    const force = options.force === true;
    const window = dailyScheduleWindow(now, this.schedule.timeZone, this.schedule.hour, this.schedule.minute);
    const cutoffAt = force ? now : window.cutoffAt;
    const scheduleKey = force ? `${window.scheduleKey}:force:${randomUUID()}` : window.scheduleKey;

    if (!force) {
      const alreadyPublished = await this.findPublishedSlot(scheduleKey, cutoffAt);
      if (alreadyPublished) return alreadyPublished;
    }

    const lockKey = DAILY_LEADERBOARD_LOCK;
    const locked = await this.acquireLock(lockKey, ownerId, now);
    if (!locked) {
      return { published: false, reason: 'locked' };
    }

    try {
      return await this.db.transaction<PublishResult>(async session => {
        if (!force) {
          const alreadyPublished = await this.findPublishedSlot(scheduleKey, cutoffAt, session);
          if (alreadyPublished) return alreadyPublished;
        }

        // Recover staging documents left by an interrupted publication from the earlier implementation.
        const abandoned = await this.models.LeaderboardPublication.find({ status: 'building' })
          .select({ publicationId: 1 }).session(session).lean();
        if (abandoned.length) {
          const publicationId = { $in: abandoned.map(run => run.publicationId) };
          await this.models.LeaderboardSnapshotEntry.deleteMany({ publicationId }, { session });
          await this.models.LeaderboardPublication.updateMany({ publicationId }, { $set: { status: 'failed' } }, { session });
        }

        const latestPub = await this.models.LeaderboardPublication.findOne()
          .sort({ generation: -1 })
          .select({ generation: 1 })
          .session(session)
          .lean();
        const generation = (latestPub?.generation ?? 0) + 1;
        const publicationId = `pub-${generation}-${randomUUID().slice(0, 8)}`;

        const profiles = await this.progression.LearnerProfile.find({
          eligible: true,
          $or: [{ distinctSolvedCount: { $gt: 0 } }, { historicalSolveCount: { $gt: 0 } }],
        }).session(session).lean();
        const day = utcDayRange(cutoffAt);
        const week = utcWeekWindow(cutoffAt);
        const month = utcMonthRange(cutoffAt);
        const xpInPeriod = (start: Date) => ({
          $sum: { $cond: [{ $gte: ['$awardedAt', start] }, '$amount', 0] },
        });
        const xp = await this.progression.XPEvent.aggregate<{
          _id: string; global: number; daily: number; weekly: number; monthly: number;
        }>([
          { $match: { awardedAt: { $lte: cutoffAt } } },
          {
            $group: {
              _id: '$userId',
              global: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$compactedAt', null] }, null] }, '$amount', 0] } },
              daily: xpInPeriod(day.start),
              weekly: xpInPeriod(week.start),
              monthly: xpInPeriod(month.start),
            },
          },
        ]).session(session);
        const badgeAgg = await this.progression.BadgeGrant.aggregate<{ _id: string; count: number }>([
          {
            $match: {
              grantedAt: { $lte: cutoffAt },
              $or: [{ status: 'active' }, { revokedAt: { $gt: cutoffAt } }],
            },
          },
          { $group: { _id: '$userId', count: { $sum: 1 } } },
        ]).session(session);
        const xpMap = new Map(xp.map(row => [row._id, row]));
        const badgeMap = new Map(badgeAgg.map(row => [row._id, row.count]));

        const specs: Array<{
          period: LeaderboardPeriod;
          periodKey: string;
          scoreFn: (p: (typeof profiles)[number]) => number;
        }> = [
          {
            period: 'global',
            periodKey: 'all',
            scoreFn: p => Math.max(0, (p.openingBalanceXP ?? 0) + (xpMap.get(p.userId)?.global ?? 0)),
          },
          { period: 'daily', periodKey: day.key, scoreFn: p => Math.max(0, xpMap.get(p.userId)?.daily ?? 0) },
          { period: 'weekly', periodKey: week.key, scoreFn: p => Math.max(0, xpMap.get(p.userId)?.weekly ?? 0) },
          { period: 'monthly', periodKey: month.key, scoreFn: p => Math.max(0, xpMap.get(p.userId)?.monthly ?? 0) },
          {
            period: 'badges',
            periodKey: 'all',
            scoreFn: p => Math.max(0, (p.historicalBadgeCount ?? 0) + (badgeMap.get(p.userId) ?? 0)),
          },
        ];

        const docs: Array<Record<string, unknown>> = [];
        for (const spec of specs) {
          const ranked = assignRanksAndTiers(
            profiles.map(p => ({
              userId: p.userId,
              displayName: publicLearnerName(p),
              xp: spec.scoreFn(p),
            })),
            profiles.length,
          );
          for (const entry of ranked.entries) {
            docs.push({
              publicationId,
              period: spec.period,
              periodKey: spec.periodKey,
              userId: entry.userId,
              displayName: entry.displayName,
              score: entry.xp,
              xp: entry.xp,
              rank: entry.rank,
              ...(spec.period === 'badges' ? { badges: entry.xp } : {}),
            });
          }
        }

        if (docs.length > 0) {
          const chunkSize = 2000;
          for (let i = 0; i < docs.length; i += chunkSize) {
            await this.models.LeaderboardSnapshotEntry.insertMany(docs.slice(i, i + chunkSize), { ordered: true, session });
          }
        }

        const publishedAt = new Date();
        // Fencing the commit prevents an expired lease holder from publishing after another worker takes over.
        const lease = await this.models.SchedulerLock.updateOne(
          { lockKey, ownerId },
          { $set: { lockedUntil: new Date(0), lastSuccessAt: publishedAt, lastScheduleKey: scheduleKey } },
          { session },
        );
        if (lease.matchedCount !== 1) throw new ChallengeError(409, 'Leaderboard publication lease changed');

        await this.models.LeaderboardPublication.create([{
          publicationId,
          generation,
          scheduleKey,
          timeZone: window.timeZone,
          cutoffAt,
          publishedAt,
          nextScheduledAt: window.nextScheduledAt,
          eligiblePopulation: profiles.length,
          status: 'published',
        }], { session });
        await this.progression.OutboxEvent.updateMany(
          { status: 'pending', createdAt: { $lte: cutoffAt } },
          { $set: { status: 'delivered', deliveredAt: publishedAt } },
          { session },
        );

        return {
          published: true,
          publicationId,
          generation,
          eligibleCount: profiles.length,
          cutoffAt: cutoffAt.toISOString(),
          publishedAt: publishedAt.toISOString(),
          nextUpdateAt: window.nextScheduledAt.toISOString(),
        };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    } finally {
      await this.releaseLock(lockKey, ownerId);
    }
  }

  async rebuild(now = new Date(), force = true, onPublished?: (result: PublishResult) => void) {
    const res = await this.publishDailySnapshots(now, { force });
    if (res.reason === 'locked') throw new ChallengeError(409, 'Leaderboard publication in progress');
    if (res.published) onPublished?.(res);
    return {
      generation: String(res.generation ?? 0),
      publicationId: res.publicationId ?? null,
      eligibleCount: res.eligibleCount ?? 0,
      cutoffAt: res.cutoffAt ?? now.toISOString(),
      publishedAt: res.publishedAt ?? now.toISOString(),
      nextUpdateAt: res.nextUpdateAt ?? dailyScheduleWindow(now, this.schedule.timeZone, this.schedule.hour, this.schedule.minute).nextScheduledAt.toISOString(),
    };
  }

  async getScheduleStatus(now = new Date()) {
    const window = dailyScheduleWindow(now, this.schedule.timeZone, this.schedule.hour, this.schedule.minute);
    const latest = await this.models.LeaderboardPublication.findOne({ status: 'published' })
      .sort({ generation: -1 })
      .lean();
    return {
      timeZone: this.schedule.timeZone,
      updateIntervalHours: 24,
      lastUpdatedAt: latest?.publishedAt ? latest.publishedAt.toISOString() : null,
      cutoffAt: latest?.cutoffAt ? latest.cutoffAt.toISOString() : null,
      nextUpdateAt: window.nextScheduledAt.toISOString(),
      publicationId: latest?.publicationId ?? null,
    };
  }

  async getLeaderboard(
    period: LeaderboardPeriod,
    viewerUserId?: string,
    limit = 100,
    now = new Date(),
    offset = 0,
  ): Promise<LeaderboardResponse> {
    if (!LEADERBOARD_PERIODS.includes(period)) {
      throw new ChallengeError(400, 'Unsupported leaderboard period');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ChallengeError(400, 'Leaderboard limit must be between 1 and 100');
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ChallengeError(400, 'Leaderboard offset must be a non-negative integer');
    }

    const window = dailyScheduleWindow(now, this.schedule.timeZone, this.schedule.hour, this.schedule.minute);
    const latest = await this.models.LeaderboardPublication.findOne({ status: 'published' })
      .sort({ generation: -1 })
      .lean();

    const periodKey = period === 'global' || period === 'badges'
      ? 'all'
      : period === 'daily'
        ? utcDayKey(latest?.cutoffAt ?? now)
        : period === 'weekly'
          ? utcWeekWindow(latest?.cutoffAt ?? now).key
          : utcMonthKey(latest?.cutoffAt ?? now);

    if (!latest) {
      return {
        period,
        periodKey,
        entries: [],
        you: null,
        totalEligible: 0,
        stale: true,
        asOf: now.toISOString(),
        lastUpdatedAt: null,
        nextUpdateAt: window.nextScheduledAt.toISOString(),
        cutoffAt: null,
        scheduleTimezone: this.schedule.timeZone,
        updateIntervalHours: 24,
      };
    }

    const [rows, viewerEntry] = await Promise.all([
      this.models.LeaderboardSnapshotEntry.find({ publicationId: latest.publicationId, period })
        .sort({ rank: 1, userId: 1 })
        .skip(offset)
        .limit(limit)
        .lean(),
      viewerUserId
        ? this.models.LeaderboardSnapshotEntry.findOne({
            publicationId: latest.publicationId,
            period,
            userId: viewerUserId,
          }).lean()
        : Promise.resolve(null),
    ]);

    const publishedIso = (latest.publishedAt ?? now).toISOString();
    return {
      period,
      periodKey,
      entries: rows.map(row => ({
        rank: row.rank,
        userId: row.userId,
        displayName: row.displayName,
        score: row.score,
        xp: row.xp,
        ...(period === 'badges' ? { badges: row.badges ?? row.score } : {}),
      })),
      you: viewerEntry ? { rank: viewerEntry.rank, score: viewerEntry.score, xp: viewerEntry.xp } : null,
      totalEligible: latest.eligiblePopulation,
      stale: latest.cutoffAt < window.cutoffAt,
      asOf: publishedIso,
      lastUpdatedAt: publishedIso,
      nextUpdateAt: window.nextScheduledAt.toISOString(),
      cutoffAt: latest.cutoffAt.toISOString(),
      scheduleTimezone: latest.timeZone,
      updateIntervalHours: 24,
    };
  }

  async computeWeeklyStandings(weekKey: string, session?: ClientSession) {
    const window = parseWeekKey(weekKey);
    if (!window) {
      throw new ChallengeError(400, 'Invalid weekKey (expected Monday YYYY-MM-DD)');
    }

    const profiles = await this.progression.LearnerProfile.find({
      eligible: true,
      $or: [{ distinctSolvedCount: { $gt: 0 } }, { historicalSolveCount: { $gt: 0 } }],
    }).session(session ?? null).lean();
    const weeklyAgg = await this.progression.XPEvent.aggregate<{ _id: string; total: number }>([
      { $match: { awardedAt: { $gte: window.start, $lt: window.end } } },
      { $group: { _id: '$userId', total: { $sum: '$amount' } } },
    ]).session(session ?? null);

    const xpMap = new Map(weeklyAgg.map(item => [item._id, Math.max(0, item.total)]));
    const computed = assignRanksAndTiers(
      profiles.map(p => ({
        userId: p.userId,
        displayName: publicLearnerName(p),
        xp: xpMap.get(p.userId) ?? 0,
      })),
      profiles.length,
    );

    return {
      weekKey: window.key,
      periodStart: window.start,
      periodEnd: window.end,
      freezeAt: window.freezeAt,
      policyVersion: POLICY_VERSION,
      eligiblePopulation: profiles.length,
      ...computed,
    };
  }

  async finalizeWeeklySnapshot(weekKey: string, now = new Date(), force = false) {
    const window = parseWeekKey(weekKey);
    if (!window) throw new ChallengeError(400, 'Invalid weekKey (expected Monday YYYY-MM-DD)');
    if (!force && now < window.freezeAt) {
      const standings = await this.computeWeeklyStandings(weekKey);
      return {
        weekKey: standings.weekKey,
        periodStart: standings.periodStart,
        periodEnd: standings.periodEnd,
        version: 0,
        status: 'provisional' as const,
        policyVersion: standings.policyVersion,
        eligiblePopulation: standings.eligiblePopulation,
        top10Seats: standings.top10Seats,
        top25Seats: standings.top25Seats,
        entries: standings.entries,
        frozenAt: standings.freezeAt,
      };
    }

    return this.db.transaction(async session => {
      // Serialize finalized versions and use the same write fence as erasures.
      await this.models.SchedulerLock.updateOne(
        { lockKey: DAILY_LEADERBOARD_LOCK }, { $inc: { privacyRevision: 1 } }, { session },
      );
      const standings = await this.computeWeeklyStandings(weekKey, session);
      const latest = await this.models.WeeklySnapshot.findOne({ weekKey })
        .sort({ version: -1 })
        .session(session);

      if (latest) {
        const same = latest.eligiblePopulation === standings.eligiblePopulation
          && JSON.stringify(latest.toObject().entries) === JSON.stringify(standings.entries);
        if (same && latest.status === 'finalized') {
          return this.formatSnapshot(latest.toObject());
        }
        if (latest.status === 'finalized') {
          latest.status = 'superseded';
          await latest.save({ session });
        }
      }

      const snapshot = new this.models.WeeklySnapshot({
        weekKey: standings.weekKey,
        periodStart: standings.periodStart,
        periodEnd: standings.periodEnd,
        version: (latest?.version ?? 0) + 1,
        status: 'finalized',
        policyVersion: standings.policyVersion,
        eligiblePopulation: standings.eligiblePopulation,
        top10Seats: standings.top10Seats,
        top25Seats: standings.top25Seats,
        entries: standings.entries,
        frozenAt: now,
        supersedesSnapshotId: latest?._id ?? null,
      });
      await snapshot.save({ session });
      return this.formatSnapshot(snapshot.toObject());
    });
  }

  async getWeeklySnapshot(weekKey: string, version?: number, now = new Date()) {
    const window = parseWeekKey(weekKey);
    if (!window) {
      throw new ChallengeError(400, 'Invalid weekKey (expected Monday YYYY-MM-DD)');
    }

    if (version !== undefined) {
      const specific = await this.models.WeeklySnapshot.findOne({ weekKey, version }).lean();
      if (!specific) throw new ChallengeError(404, 'Weekly snapshot version not found');
      return this.formatSnapshot(specific);
    }

    const latest = await this.models.WeeklySnapshot.findOne({ weekKey, status: 'finalized' })
      .sort({ version: -1 })
      .lean();
    if (latest) {
      return this.formatSnapshot(latest);
    }

    if (now.getTime() >= window.freezeAt.getTime()) {
      return this.finalizeWeeklySnapshot(weekKey, now, false);
    }

    const preview = await this.computeWeeklyStandings(weekKey);
    return {
      weekKey: preview.weekKey,
      periodStart: preview.periodStart,
      periodEnd: preview.periodEnd,
      version: 0,
      status: 'provisional' as const,
      policyVersion: preview.policyVersion,
      eligiblePopulation: preview.eligiblePopulation,
      top10Seats: preview.top10Seats,
      top25Seats: preview.top25Seats,
      entries: preview.entries,
      frozenAt: preview.freezeAt,
    };
  }

  private formatSnapshot(doc: Record<string, unknown>) {
    return {
      snapshotId: String(doc._id),
      weekKey: doc.weekKey,
      periodStart: doc.periodStart,
      periodEnd: doc.periodEnd,
      version: doc.version,
      status: doc.status,
      policyVersion: doc.policyVersion,
      eligiblePopulation: doc.eligiblePopulation,
      top10Seats: doc.top10Seats,
      top25Seats: doc.top25Seats,
      entries: doc.entries,
      frozenAt: doc.frozenAt,
      supersedesSnapshotId: doc.supersedesSnapshotId ? String(doc.supersedesSnapshotId) : null,
    };
  }
}
