import type { Connection } from 'mongoose';
import { ChallengeError } from '../challenges/validation.js';
import type { RedisStore } from '../config/redis.js';
import { progressionModels } from '../progression/models.js';
import { POLICY_VERSION } from '../progression/service.js';
import { leaderboardModels, type TierName } from './models.js';
import { parseWeekKey, utcDayKey, utcDayRange, utcMonthKey, utcMonthRange, utcWeekWindow } from './periods.js';

export const LEADERBOARD_PERIODS = ['global', 'daily', 'weekly', 'monthly', 'badges'] as const;
export type LeaderboardPeriod = (typeof LEADERBOARD_PERIODS)[number];

const GEN_KEY = 'dc:m03:lb:gen';
const STALE_WINDOW_MS = 60_000;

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
}

interface CachedBoard {
  period: LeaderboardPeriod;
  periodKey: string;
  ranked: LeaderboardEntryDTO[];
  totalEligible: number;
  cachedAt: number;
}

function zsetKey(gen: string, period: LeaderboardPeriod, periodKey: string): string {
  return period === 'global' || period === 'badges'
    ? `dc:m03:lb:g${gen}:${period}`
    : `dc:m03:lb:g${gen}:${period}:${periodKey}`;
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
  private readonly staleCache = new Map<string, CachedBoard>();
  private generationCounter = 0;

  constructor(
    private readonly db: Connection,
    private readonly redis: Pick<
      RedisStore,
      'isReady' | 'get' | 'set' | 'del' | 'expire' | 'zadd' | 'zincrby' | 'zrem' | 'zscore' | 'zrevrangeWithScores' | 'zcount' | 'zcard'
    >,
  ) {
    this.models = leaderboardModels(db);
    this.progression = progressionModels(db);
  }

  async initialize(): Promise<void> {
    try {
      await Promise.all(Object.values(this.models).map(model => model.init()));
    } catch {
      throw new Error('Leaderboard storage initialization failed. Check collection and index permissions.');
    }
  }

  async rebuild(now = new Date()): Promise<{ generation: string; eligibleCount: number }> {
    if (!this.redis.isReady()) {
      throw new ChallengeError(503, 'Leaderboard cache unavailable');
    }

    const currentGenText = await this.redis.get(GEN_KEY).catch(() => null);
    const currentGen = currentGenText && /^\d+$/.test(currentGenText) ? Number(currentGenText) : 0;
    this.generationCounter = Math.max(this.generationCounter, currentGen) + 1;
    const nextGen = String(this.generationCounter);

    const day = utcDayRange(now);
    const week = utcWeekWindow(now);
    const month = utcMonthRange(now);

    const [profiles, periodAgg] = await Promise.all([
      this.progression.LearnerProfile.find({ eligible: true }).lean(),
      this.progression.XPEvent.aggregate<{ _id: { bucket: string; userId: string }; total: number }>([
        { $match: { awardedAt: { $gte: month.start < week.start ? month.start : week.start } } },
        {
          $facet: {
            daily: [
              { $match: { awardedAt: { $gte: day.start, $lt: day.end } } },
              { $group: { _id: '$userId', total: { $sum: '$amount' } } },
            ],
            weekly: [
              { $match: { awardedAt: { $gte: week.start, $lt: week.end } } },
              { $group: { _id: '$userId', total: { $sum: '$amount' } } },
            ],
            monthly: [
              { $match: { awardedAt: { $gte: month.start, $lt: month.end } } },
              { $group: { _id: '$userId', total: { $sum: '$amount' } } },
            ],
          },
        },
      ]),
    ]);

    const facet = (periodAgg[0] ?? {}) as unknown as {
      daily?: Array<{ _id: string; total: number }>;
      weekly?: Array<{ _id: string; total: number }>;
      monthly?: Array<{ _id: string; total: number }>;
    };

    const dailyMap = new Map((facet.daily ?? []).map(item => [item._id, Math.max(0, item.total)]));
    const weeklyMap = new Map((facet.weekly ?? []).map(item => [item._id, Math.max(0, item.total)]));
    const monthlyMap = new Map((facet.monthly ?? []).map(item => [item._id, Math.max(0, item.total)]));

    const globalEntries: Array<{ score: number; member: string }> = [];
    const dailyEntries: Array<{ score: number; member: string }> = [];
    const weeklyEntries: Array<{ score: number; member: string }> = [];
    const monthlyEntries: Array<{ score: number; member: string }> = [];
    const badgeEntries: Array<{ score: number; member: string }> = [];

    for (const profile of profiles) {
      const member = profile.userId;
      globalEntries.push({ member, score: Math.max(0, profile.totalXP) });
      dailyEntries.push({ member, score: dailyMap.get(member) ?? 0 });
      weeklyEntries.push({ member, score: weeklyMap.get(member) ?? 0 });
      monthlyEntries.push({ member, score: monthlyMap.get(member) ?? 0 });
      badgeEntries.push({ member, score: Math.max(0, profile.activeBadgeCount) });
    }

    const keys = {
      global: zsetKey(nextGen, 'global', 'all'),
      daily: zsetKey(nextGen, 'daily', day.key),
      weekly: zsetKey(nextGen, 'weekly', week.key),
      monthly: zsetKey(nextGen, 'monthly', month.key),
      badges: zsetKey(nextGen, 'badges', 'all'),
    };

    await Promise.all([
      this.redis.zadd(keys.global, globalEntries),
      this.redis.zadd(keys.daily, dailyEntries),
      this.redis.zadd(keys.weekly, weeklyEntries),
      this.redis.zadd(keys.monthly, monthlyEntries),
      this.redis.zadd(keys.badges, badgeEntries),
    ]);

    // Switch readers atomically to the caught-up generation after all writes complete.
    await this.redis.set(GEN_KEY, nextGen);
    await this.redis.set(`dc:m03:lb:g${nextGen}:ready`, '1');

    // Mark pending outbox events up to now as delivered since rebuild caught up from durable records.
    await this.progression.OutboxEvent.updateMany(
      { status: 'pending', createdAt: { $lte: now } },
      { $set: { status: 'delivered', deliveredAt: new Date() } },
    );

    this.refreshStaleSnapshotsFromData(now, profiles, dailyMap, weeklyMap, monthlyMap);

    return { generation: nextGen, eligibleCount: profiles.length };
  }

  private refreshStaleSnapshotsFromData(
    now: Date,
    profiles: Array<{ userId: string; displayName?: string | null; username?: string | null; totalXP: number; activeBadgeCount: number }>,
    dailyMap: Map<string, number>,
    weeklyMap: Map<string, number>,
    monthlyMap: Map<string, number>,
  ) {
    const cachedAt = Date.now();
    const specs: Array<{ period: LeaderboardPeriod; periodKey: string; scoreFn: (p: typeof profiles[number]) => number }> = [
      { period: 'global', periodKey: 'all', scoreFn: p => Math.max(0, p.totalXP) },
      { period: 'daily', periodKey: utcDayKey(now), scoreFn: p => dailyMap.get(p.userId) ?? 0 },
      { period: 'weekly', periodKey: utcWeekWindow(now).key, scoreFn: p => weeklyMap.get(p.userId) ?? 0 },
      { period: 'monthly', periodKey: utcMonthKey(now), scoreFn: p => monthlyMap.get(p.userId) ?? 0 },
      { period: 'badges', periodKey: 'all', scoreFn: p => Math.max(0, p.activeBadgeCount) },
    ];

    for (const spec of specs) {
      const ranked = assignRanksAndTiers(
        profiles.map(p => ({
          userId: p.userId,
          displayName: p.displayName ?? p.username ?? p.userId,
          xp: spec.scoreFn(p),
        })),
        profiles.length,
      ).entries.map(item => ({
        rank: item.rank,
        userId: item.userId,
        displayName: item.displayName,
        score: item.xp,
        xp: item.xp,
        ...(spec.period === 'badges' ? { badges: item.xp } : {}),
      }));

      this.staleCache.set(`${spec.period}:${spec.periodKey}`, {
        period: spec.period,
        periodKey: spec.periodKey,
        ranked,
        totalEligible: profiles.length,
        cachedAt,
      });
    }
  }

  async flushOutbox(now = new Date()): Promise<number> {
    if (!this.redis.isReady()) return 0;
    const gen = await this.redis.get(GEN_KEY).catch(() => null);
    if (!gen) {
      await this.rebuild(now);
      return 0;
    }

    const pending = await this.progression.OutboxEvent.find({ status: 'pending' })
      .sort({ createdAt: 1 })
      .limit(200);

    let processed = 0;
    for (const event of pending) {
      try {
        if (event.eventType === 'learner.erased') {
          const day = utcDayKey(now);
          const week = utcWeekWindow(now).key;
          const month = utcMonthKey(now);
          await Promise.all([
            this.redis.zrem(zsetKey(gen, 'global', 'all'), event.userId),
            this.redis.zrem(zsetKey(gen, 'daily', day), event.userId),
            this.redis.zrem(zsetKey(gen, 'weekly', week), event.userId),
            this.redis.zrem(zsetKey(gen, 'monthly', month), event.userId),
            this.redis.zrem(zsetKey(gen, 'badges', 'all'), event.userId),
          ]);
        } else if (event.eventType === 'xp.recorded') {
          const payload = event.payload as { amount?: number; awardedAt?: string; activeBadgeCount?: number };
          const awardedAt = payload.awardedAt ? new Date(payload.awardedAt) : now;
          const amount = typeof payload.amount === 'number' ? payload.amount : 0;

          const profile = await this.progression.LearnerProfile.findOne({ userId: event.userId }).lean();
          if (profile?.eligible) {
            const globalKey = zsetKey(gen, 'global', 'all');
            // Always write authoritative totalXP from Mongo so clamped corrections never produce negative Redis scores.
            await this.redis.zadd(globalKey, [{ member: event.userId, score: Math.max(0, profile.totalXP) }]);

            if (typeof payload.activeBadgeCount === 'number') {
              await this.redis.zadd(zsetKey(gen, 'badges', 'all'), [
                { member: event.userId, score: Math.max(0, payload.activeBadgeCount) },
              ]);
            }

            const eventDay = utcDayKey(awardedAt);
            const currentDay = utcDayKey(now);
            if (eventDay === currentDay) {
              const k = zsetKey(gen, 'daily', currentDay);
              if (await this.redis.zcard(k) > 0) await this.redis.zincrby(k, amount, event.userId);
            }

            const eventWeek = utcWeekWindow(awardedAt).key;
            const currentWeek = utcWeekWindow(now).key;
            if (eventWeek === currentWeek) {
              const k = zsetKey(gen, 'weekly', currentWeek);
              if (await this.redis.zcard(k) > 0) await this.redis.zincrby(k, amount, event.userId);
            }

            const eventMonth = utcMonthKey(awardedAt);
            const currentMonth = utcMonthKey(now);
            if (eventMonth === currentMonth) {
              const k = zsetKey(gen, 'monthly', currentMonth);
              if (await this.redis.zcard(k) > 0) await this.redis.zincrby(k, amount, event.userId);
            }
          }
        }
        event.status = 'delivered';
        event.deliveredAt = new Date();
        await event.save();
        processed += 1;
      } catch (err) {
        event.attempts += 1;
        event.lastError = err instanceof Error ? err.message : 'Redis sync failed';
        await event.save();
        break;
      }
    }
    return processed;
  }

  async syncLearnerInActiveBoard(userId: string, now = new Date()): Promise<void> {
    if (!this.redis.isReady()) return;
    const gen = await this.redis.get(GEN_KEY).catch(() => null);
    if (!gen) return;
    const profile = await this.progression.LearnerProfile.findOne({ userId }).lean();
    const keys = [
      zsetKey(gen, 'global', 'all'),
      zsetKey(gen, 'daily', utcDayKey(now)),
      zsetKey(gen, 'weekly', utcWeekWindow(now).key),
      zsetKey(gen, 'monthly', utcMonthKey(now)),
      zsetKey(gen, 'badges', 'all'),
    ];
    if (!profile || !profile.eligible) {
      await Promise.all(keys.map(k => this.redis.zrem(k, userId)));
      return;
    }
    const existing = await this.redis.zscore(keys[0]!, userId);
    if (existing === null) {
      await Promise.all([
        this.redis.zadd(keys[0]!, [{ member: userId, score: profile.totalXP }]),
        this.redis.zadd(keys[1]!, [{ member: userId, score: 0 }]),
        this.redis.zadd(keys[2]!, [{ member: userId, score: 0 }]),
        this.redis.zadd(keys[3]!, [{ member: userId, score: 0 }]),
        this.redis.zadd(keys[4]!, [{ member: userId, score: profile.activeBadgeCount }]),
      ]);
    }
  }

  private periodKeyFor(period: LeaderboardPeriod, now: Date): string {
    switch (period) {
      case 'global':
      case 'badges':
        return 'all';
      case 'daily':
        return utcDayKey(now);
      case 'weekly':
        return utcWeekWindow(now).key;
      case 'monthly':
        return utcMonthKey(now);
    }
  }

  async getLeaderboard(
    period: LeaderboardPeriod,
    viewerUserId?: string,
    limit = 100,
    now = new Date(),
  ): Promise<LeaderboardResponse> {
    if (!LEADERBOARD_PERIODS.includes(period)) {
      throw new ChallengeError(400, 'Unsupported leaderboard period');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ChallengeError(400, 'Leaderboard limit must be between 1 and 100');
    }

    const periodKey = this.periodKeyFor(period, now);
    const cacheKey = `${period}:${periodKey}`;

    if (this.redis.isReady()) {
      try {
        let gen = await this.redis.get(GEN_KEY);
        const ready = gen ? await this.redis.get(`dc:m03:lb:g${gen}:ready`) : null;
        let key = gen ? zsetKey(gen, period, periodKey) : '';
        if (!gen || !ready || (period !== 'global' && period !== 'badges' && (await this.redis.zcard(key)) === 0)) {
          const rebuilt = await this.rebuild(now);
          gen = rebuilt.generation;
          key = zsetKey(gen, period, periodKey);
        } else {
          await this.flushOutbox(now);
        }

        const totalEligible = await this.redis.zcard(key);
        const entries = await this.readTopWithDeterministicTies(key, limit, period);
        let you: { rank: number; score: number; xp: number } | null = null;
        if (viewerUserId) {
          const viewerScore = await this.redis.zscore(key, viewerUserId);
          if (viewerScore !== null) {
            const strictlyHigher = await this.redis.zcount(key, `(${viewerScore}`, '+inf');
            you = { rank: strictlyHigher + 1, score: viewerScore, xp: viewerScore };
          }
        }

        // Update stale fallback cache whenever we serve a full-enough snapshot.
        const fullTop = limit === 100 ? entries : await this.readTopWithDeterministicTies(key, 100, period);
        this.staleCache.set(cacheKey, {
          period,
          periodKey,
          ranked: fullTop,
          totalEligible,
          cachedAt: Date.now(),
        });

        return {
          period,
          periodKey,
          entries,
          you,
          totalEligible,
          stale: false,
          asOf: now.toISOString(),
        };
      } catch {
        // Fall through to stale snapshot check on Redis failure.
      }
    }

    const cached = this.staleCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt <= STALE_WINDOW_MS) {
      const sliced = cached.ranked.slice(0, limit);
      const foundYou = viewerUserId ? cached.ranked.find(item => item.userId === viewerUserId) : undefined;
      return {
        period,
        periodKey,
        entries: sliced,
        you: foundYou ? { rank: foundYou.rank, score: foundYou.score, xp: foundYou.xp } : null,
        totalEligible: cached.totalEligible,
        stale: true,
        asOf: new Date(cached.cachedAt).toISOString(),
      };
    }

    throw new ChallengeError(503, 'Leaderboard service unavailable');
  }

  private async readTopWithDeterministicTies(
    key: string,
    limit: number,
    period: LeaderboardPeriod,
  ): Promise<LeaderboardEntryDTO[]> {
    const rawSlice = await this.redis.zrevrangeWithScores(key, 0, limit - 1);
    if (rawSlice.length === 0) return [];

    // Ensure equal-score ties are sorted ascending by userId even across the cutoff boundary.
    const minScore = rawSlice[rawSlice.length - 1]!.score;
    const strictlyAboveCount = await this.redis.zcount(key, `(${minScore}`, '+inf');
    const tiedCount = await this.redis.zcount(key, minScore, minScore);

    let orderedRaw = rawSlice;
    if (strictlyAboveCount + tiedCount > rawSlice.length) {
      const extended = await this.redis.zrevrangeWithScores(key, 0, strictlyAboveCount + tiedCount - 1);
      orderedRaw = extended;
    }

    // Group by score descending, then sort each tie group by userId ascending.
    const groups: Array<{ score: number; members: string[] }> = [];
    for (const item of orderedRaw) {
      const lastGroup = groups[groups.length - 1];
      if (!lastGroup || lastGroup.score !== item.score) {
        groups.push({ score: item.score, members: [item.member] });
      } else {
        lastGroup.members.push(item.member);
      }
    }

    const flattened: Array<{ member: string; score: number; rank: number }> = [];
    let indexOffset = 0;
    for (const group of groups) {
      group.members.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const rank = indexOffset + 1;
      for (const member of group.members) {
        flattened.push({ member, score: group.score, rank });
        if (flattened.length >= limit) break;
      }
      indexOffset += group.members.length;
      if (flattened.length >= limit) break;
    }

    const profiles = await this.progression.LearnerProfile.find({
      userId: { $in: flattened.map(f => f.member) },
    }).lean();
    const profileMap = new Map(profiles.map(p => [p.userId, p]));

    return flattened.map(item => {
      const profile = profileMap.get(item.member);
      return {
        rank: item.rank,
        userId: item.member,
        displayName: profile?.displayName ?? profile?.username ?? item.member,
        score: item.score,
        xp: item.score,
        ...(period === 'badges' ? { badges: item.score } : {}),
      };
    });
  }

  async computeWeeklyStandings(weekKey: string) {
    const window = parseWeekKey(weekKey);
    if (!window) {
      throw new ChallengeError(400, 'Invalid weekKey (expected Monday YYYY-MM-DD)');
    }

    const [profiles, weeklyAgg] = await Promise.all([
      this.progression.LearnerProfile.find({ eligible: true }).lean(),
      this.progression.XPEvent.aggregate<{ _id: string; total: number }>([
        { $match: { awardedAt: { $gte: window.start, $lt: window.end } } },
        { $group: { _id: '$userId', total: { $sum: '$amount' } } },
      ]),
    ]);

    const xpMap = new Map(weeklyAgg.map(item => [item._id, Math.max(0, item.total)]));
    const computed = assignRanksAndTiers(
      profiles.map(p => ({
        userId: p.userId,
        displayName: p.displayName ?? p.username ?? p.userId,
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
    const standings = await this.computeWeeklyStandings(weekKey);
    if (!force && now.getTime() < standings.freezeAt.getTime()) {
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
