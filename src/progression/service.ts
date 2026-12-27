import { createHash } from 'node:crypto';
import type { ClientSession, Connection, Types } from 'mongoose';
import { ChallengeError, integer, record } from '../challenges/validation.js';
import { utcDayRange, utcMonthRange, utcWeekWindow } from '../leaderboard/periods.js';
import {
  BADGE_CATALOG,
  progressionModels,
  XP_PRODUCERS,
  XP_SOURCE_TYPES,
  type BadgeKey,
  type XPProducer,
  type XPSourceType,
} from './models.js';

export const POLICY_VERSION = 1;
export const DOJO_STREAK_BONUS_XP = 50;

const PRODUCER_ALLOWED_SOURCES: Record<XPProducer, readonly XPSourceType[]> = {
  arena: ['debug_arena'],
  workspace: ['workspace'],
  dojo: ['dojo', 'dojo_streak_bonus'],
  admin: ['correction'],
};

function payloadDigest(data: unknown): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

function nonEmptyString(value: unknown, field: string, maxLength = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new ChallengeError(422, `Invalid ${field}`);
  }
  return value.trim();
}

function parseAwardedAt(value: unknown): Date {
  if (value === undefined) return new Date();
  if (typeof value !== 'string' || !value.trim()) {
    throw new ChallengeError(422, 'Invalid awardedAt timestamp');
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ChallengeError(422, 'Invalid awardedAt timestamp');
  }
  return date;
}

export interface ArenaWinInput {
  userId: string;
  sessionId: Types.ObjectId;
  attemptId: Types.ObjectId;
  challengeId: Types.ObjectId;
  challengeSlug: string;
  revisionId: Types.ObjectId;
  baseXP: number;
  remainingSeconds: number;
  remainingHearts: number;
  earnedXP: number;
  awardedAt: Date;
  awardXP?: boolean;
}

export interface RosterInput {
  username?: string | null;
  displayName?: string | null;
  profileImage?: string | null;
  eligible?: boolean;
}

export class XPService {
  readonly models;

  constructor(private readonly db: Connection) {
    this.models = progressionModels(db);
  }

  async initialize(): Promise<void> {
    try {
      await Promise.all(Object.values(this.models).map(model => model.init()));
    } catch {
      throw new Error('Progression storage initialization failed. Check collection and index permissions.');
    }
  }

  async ensureLearner(userId: string, profile?: RosterInput, session?: ClientSession): Promise<void> {
    const cleanId = nonEmptyString(userId, 'userId', 160);
    const setFields: Record<string, unknown> = {};
    if (profile) {
      if (profile.username !== undefined) setFields.username = profile.username;
      if (profile.displayName !== undefined) setFields.displayName = profile.displayName;
      if (profile.profileImage !== undefined) setFields.profileImage = profile.profileImage;
      if (profile.eligible !== undefined) setFields.eligible = profile.eligible;
    }

    const setOnInsert: Record<string, unknown> = {
      userId: cleanId,
      totalXP: 0,
      arenaXP: 0,
      openingBalanceXP: 0,
      distinctSolvedCount: 0,
      activeBadgeCount: 0,
      historicalSolveCount: 0,
      historicalBadgeCount: 0,
    };
    if (!Object.hasOwn(setFields, 'eligible')) {
      setOnInsert.eligible = true;
    }

    await this.models.LearnerProfile.updateOne(
      { userId: cleanId },
      {
        $setOnInsert: setOnInsert,
        ...(Object.keys(setFields).length ? { $set: setFields } : {}),
      },
      { upsert: true, session },
    );
  }

  async syncRoster(userId: string, rawBody: unknown) {
    const body = record(rawBody, ['username', 'displayName', 'profileImage', 'eligible']);
    const update: RosterInput = {};
    if (body.username !== undefined) {
      update.username = body.username === null ? null : nonEmptyString(body.username, 'username', 120);
    }
    if (body.displayName !== undefined) {
      update.displayName = body.displayName === null ? null : nonEmptyString(body.displayName, 'displayName', 160);
    }
    if (body.profileImage !== undefined) {
      update.profileImage = body.profileImage === null ? null : nonEmptyString(body.profileImage, 'profileImage', 512);
    }
    if (body.eligible !== undefined) {
      if (typeof body.eligible !== 'boolean') throw new ChallengeError(422, 'Invalid eligible flag');
      update.eligible = body.eligible;
    }

    await this.ensureLearner(userId, update);
    const saved = await this.models.LearnerProfile.findOne({ userId }).lean();
    return {
      userId: saved!.userId,
      username: saved!.username,
      displayName: saved!.displayName,
      profileImage: saved!.profileImage,
      eligible: saved!.eligible,
      totalXP: saved!.totalXP,
    };
  }

  async recordArenaWin(input: ArenaWinInput, session: ClientSession) {
    await this.ensureLearner(input.userId, undefined, session);
    const shouldAwardXP = input.awardXP !== false && input.earnedXP > 0;
    let xpEvent: InstanceType<typeof this.models.XPEvent> | null = null;

    if (shouldAwardXP) {
      const sourceEventId = input.sessionId.toHexString();
      const canonicalHash = payloadDigest({
        userId: input.userId,
        sourceType: 'debug_arena',
        amount: input.earnedXP,
        debugResultId: input.attemptId.toHexString(),
        challengeId: input.challengeId.toHexString(),
        revisionId: input.revisionId.toHexString(),
        baseXP: input.baseXP,
        remainingSeconds: input.remainingSeconds,
        remainingHearts: input.remainingHearts,
      });

      const existing = await this.models.XPEvent.findOne({ producer: 'arena', sourceEventId }).session(session);
      if (existing) {
        if (existing.payloadHash !== canonicalHash) {
          throw new ChallengeError(409, 'Conflicting duplicate Arena award');
        }
        return { xpEvent: existing, newlyGrantedBadges: [] as BadgeKey[], isNewDistinctSolve: false };
      }

      xpEvent = new this.models.XPEvent({
        userId: input.userId,
        amount: input.earnedXP,
        sourceType: 'debug_arena',
        producer: 'arena',
        sourceEventId,
        payloadHash: canonicalHash,
        debugResultId: input.attemptId.toHexString(),
        challengeId: input.challengeId,
        challengeSlug: input.challengeSlug,
        revisionId: input.revisionId,
        scoringInputs: {
          baseXP: input.baseXP,
          remainingSeconds: input.remainingSeconds,
          remainingHearts: input.remainingHearts,
          policyVersion: POLICY_VERSION,
        },
        awardedAt: input.awardedAt,
      });
      await xpEvent.save({ session });
    }

    const existingSolve = await this.models.ChallengeSolve.findOne({
      userId: input.userId,
      challengeId: input.challengeId,
    }).session(session);

    let isNewDistinctSolve = false;
    if (!existingSolve) {
      isNewDistinctSolve = true;
      await new this.models.ChallengeSolve({
        userId: input.userId,
        challengeId: input.challengeId,
        challengeSlug: input.challengeSlug,
        firstSessionId: input.sessionId,
        firstRevisionId: input.revisionId,
        firstSolvedAt: input.awardedAt,
        solveCount: 1,
        bestXP: input.earnedXP,
        active: true,
      }).save({ session });
    } else {
      const wasInactive = !existingSolve.active;
      if (wasInactive) isNewDistinctSolve = true;
      existingSolve.active = true;
      existingSolve.solveCount += 1;
      existingSolve.bestXP = Math.max(existingSolve.bestXP, input.earnedXP);
      await existingSolve.save({ session });
    }

    const activeSolves = await this.models.ChallengeSolve.find({
      userId: input.userId,
      active: true,
    })
      .sort({ firstSolvedAt: 1 })
      .session(session)
      .lean();

    const profile = await this.models.LearnerProfile.findOne({ userId: input.userId }).session(session);
    const totalSolves = activeSolves.length + (profile?.historicalSolveCount ?? 0);

    const newlyGrantedBadges: BadgeKey[] = [];
    for (const def of BADGE_CATALOG) {
      if (totalSolves < def.threshold) continue;
      const grant = await this.models.BadgeGrant.findOne({
        userId: input.userId,
        badgeKey: def.key,
      }).session(session);
      const evidence = activeSolves.slice(0, def.threshold).map(solve => ({
        challengeId: solve.challengeId,
        challengeSlug: solve.challengeSlug,
        sessionId: solve.firstSessionId,
      }));
      if (!grant) {
        await new this.models.BadgeGrant({
          userId: input.userId,
          badgeKey: def.key,
          badgeName: def.name,
          threshold: def.threshold,
          policyVersion: POLICY_VERSION,
          evidence,
          status: 'active',
          grantedAt: input.awardedAt,
        }).save({ session });
        newlyGrantedBadges.push(def.key);
      } else if (grant.status === 'revoked') {
        grant.status = 'active';
        grant.revokedAt = null;
        grant.revocationReason = null;
        grant.evidence = evidence as unknown as typeof grant.evidence;
        grant.grantedAt = input.awardedAt;
        await grant.save({ session });
        newlyGrantedBadges.push(def.key);
      }
    }

    const activeBadges = await this.models.BadgeGrant.countDocuments({
      userId: input.userId,
      status: 'active',
    }).session(session);

    await this.models.LearnerProfile.updateOne(
      { userId: input.userId },
      {
        ...(shouldAwardXP ? { $inc: { totalXP: input.earnedXP, arenaXP: input.earnedXP } } : {}),
        $set: {
          distinctSolvedCount: activeSolves.length,
          activeBadgeCount: activeBadges + (profile?.historicalBadgeCount ?? 0),
        },
      },
      { session },
    );

    if (xpEvent) {
      await new this.models.OutboxEvent({
        eventType: 'xp.recorded',
        userId: input.userId,
        xpEventId: xpEvent._id,
        payload: {
          amount: input.earnedXP,
          awardedAt: input.awardedAt.toISOString(),
          activeBadgeCount: activeBadges + (profile?.historicalBadgeCount ?? 0),
        },
      }).save({ session });
    }

    return { xpEvent, newlyGrantedBadges, isNewDistinctSolve };
  }

  async recordExternalAward(rawBody: unknown, authenticatedSubject: string, allowedProducerHint?: XPProducer) {
    const body = record(rawBody, ['userId', 'producer', 'sourceType', 'sourceEventId', 'amount', 'streakDays', 'awardedAt']);
    const userId = nonEmptyString(body.userId, 'userId', 160);
    const producer = nonEmptyString(body.producer, 'producer', 32) as XPProducer;
    if (!XP_PRODUCERS.includes(producer) || producer === 'arena' || producer === 'admin') {
      throw new ChallengeError(403, 'Producer is not authorized for external XP events');
    }
    if (allowedProducerHint && producer !== allowedProducerHint) {
      throw new ChallengeError(403, 'Service identity cannot emit events for another producer');
    }
    const sourceType = nonEmptyString(body.sourceType, 'sourceType', 32) as XPSourceType;
    if (!XP_SOURCE_TYPES.includes(sourceType) || !PRODUCER_ALLOWED_SOURCES[producer].includes(sourceType)) {
      throw new ChallengeError(403, 'Producer is not authorized to issue this event type');
    }

    const sourceEventId = nonEmptyString(body.sourceEventId, 'sourceEventId', 160);
    const awardedAt = parseAwardedAt(body.awardedAt);

    let amount: number;
    let streakDays: number | null = null;
    if (sourceType === 'dojo_streak_bonus') {
      streakDays = integer(body.streakDays, 'streakDays');
      if (streakDays < 7 || streakDays % 7 !== 0) {
        throw new ChallengeError(422, 'Dojo streak bonus requires a multiple of 7 days');
      }
      if (body.amount !== undefined && body.amount !== DOJO_STREAK_BONUS_XP) {
        throw new ChallengeError(422, 'Dojo streak bonus amount must equal 50 XP');
      }
      amount = DOJO_STREAK_BONUS_XP;
    } else {
      amount = integer(body.amount, 'amount');
      if (amount < 1) throw new ChallengeError(422, 'XP award amount must be positive');
    }

    const canonicalHash = payloadDigest({
      userId,
      producer,
      sourceType,
      amount,
      streakDays,
      awardedAt: awardedAt.toISOString(),
    });

    return this.db.transaction(async session => {
      const existing = await this.models.XPEvent.findOne({ producer, sourceEventId }).session(session);
      if (existing) {
        if (existing.payloadHash !== canonicalHash) {
          throw new ChallengeError(409, 'Source event ID already recorded with different data');
        }
        return { duplicate: true, event: this.formatEvent(existing.toObject()) };
      }

      if (sourceType === 'dojo_streak_bonus' && streakDays !== null) {
        const existingMilestone = await this.models.XPEvent.findOne({
          userId,
          sourceType: 'dojo_streak_bonus',
          streakDays,
        }).session(session);
        if (existingMilestone) {
          return { duplicate: true, event: this.formatEvent(existingMilestone.toObject()) };
        }
      }

      await this.ensureLearner(userId, undefined, session);
      const xpEvent = new this.models.XPEvent({
        userId,
        amount,
        sourceType,
        producer,
        sourceEventId,
        payloadHash: canonicalHash,
        streakDays,
        scoringInputs: {
          streakDays,
          policyVersion: POLICY_VERSION,
        },
        awardedAt,
        correctionReason: `Recorded by ${authenticatedSubject}`,
      });
      await xpEvent.save({ session });

      await this.models.LearnerProfile.updateOne(
        { userId },
        { $inc: { totalXP: amount } },
        { session },
      );

      await new this.models.OutboxEvent({
        eventType: 'xp.recorded',
        userId,
        xpEventId: xpEvent._id,
        payload: {
          amount,
          awardedAt: awardedAt.toISOString(),
        },
      }).save({ session });

      return { duplicate: false, event: this.formatEvent(xpEvent.toObject()) };
    });
  }

  async recordCorrection(rawBody: unknown, curatorSubject: string) {
    const body = record(rawBody, ['targetEventId', 'sourceEventId', 'amountDelta', 'reason', 'revokeChallengeSolve']);
    const targetEventId = nonEmptyString(body.targetEventId, 'targetEventId', 64);
    if (!/^[a-f0-9]{24}$/i.test(targetEventId)) {
      throw new ChallengeError(400, 'Invalid targetEventId');
    }
    const sourceEventId = nonEmptyString(body.sourceEventId, 'sourceEventId', 160);
    const reason = nonEmptyString(body.reason, 'reason', 512);
    if (typeof body.amountDelta !== 'number' || !Number.isSafeInteger(body.amountDelta) || body.amountDelta === 0) {
      throw new ChallengeError(422, 'amountDelta must be a nonzero safe integer');
    }
    const amountDelta = body.amountDelta;
    const revokeSolve = body.revokeChallengeSolve === true;

    const canonicalHash = payloadDigest({ targetEventId, amountDelta, reason, revokeSolve });

    return this.db.transaction(async session => {
      const existing = await this.models.XPEvent.findOne({ producer: 'admin', sourceEventId }).session(session);
      if (existing) {
        if (existing.payloadHash !== canonicalHash) {
          throw new ChallengeError(409, 'Correction sourceEventId conflicts with existing record');
        }
        return { duplicate: true, event: this.formatEvent(existing.toObject()), revokedBadges: [] as BadgeKey[] };
      }

      const target = await this.models.XPEvent.findById(targetEventId).session(session);
      if (!target) {
        throw new ChallengeError(404, 'Target XP event not found');
      }

      const profile = await this.models.LearnerProfile.findOne({ userId: target.userId }).session(session);
      if (!profile) {
        throw new ChallengeError(404, 'Learner profile not found');
      }

      const nextTotal = Math.max(0, profile.totalXP + amountDelta);
      const arenaDelta = target.sourceType === 'debug_arena' ? amountDelta : 0;
      const nextArena = Math.max(0, profile.arenaXP + arenaDelta);

      const correction = new this.models.XPEvent({
        userId: target.userId,
        amount: amountDelta,
        sourceType: 'correction',
        producer: 'admin',
        sourceEventId,
        payloadHash: canonicalHash,
        challengeId: target.challengeId,
        challengeSlug: target.challengeSlug,
        revisionId: target.revisionId,
        compensatesEventId: target._id,
        correctionReason: `${reason} (by ${curatorSubject})`,
        scoringInputs: { policyVersion: POLICY_VERSION },
        awardedAt: target.awardedAt,
      });
      await correction.save({ session });

      const revokedBadges: BadgeKey[] = [];
      if (revokeSolve && target.challengeId) {
        await this.models.ChallengeSolve.updateOne(
          { userId: target.userId, challengeId: target.challengeId },
          { $set: { active: false } },
          { session },
        );
      }

      const activeSolvesCount = await this.models.ChallengeSolve.countDocuments({
        userId: target.userId,
        active: true,
      }).session(session);
      const totalSolves = activeSolvesCount + profile.historicalSolveCount;

      const grants = await this.models.BadgeGrant.find({ userId: target.userId, status: 'active' }).session(session);
      for (const grant of grants) {
        if (totalSolves < grant.threshold) {
          grant.status = 'revoked';
          grant.revokedAt = new Date();
          grant.revocationReason = reason;
          await grant.save({ session });
          revokedBadges.push(grant.badgeKey as BadgeKey);
        }
      }

      const activeBadges = await this.models.BadgeGrant.countDocuments({
        userId: target.userId,
        status: 'active',
      }).session(session);

      await this.models.LearnerProfile.updateOne(
        { userId: target.userId },
        {
          $set: {
            totalXP: nextTotal,
            arenaXP: nextArena,
            distinctSolvedCount: activeSolvesCount,
            activeBadgeCount: activeBadges + profile.historicalBadgeCount,
          },
        },
        { session },
      );

      await new this.models.OutboxEvent({
        eventType: 'xp.recorded',
        userId: target.userId,
        xpEventId: correction._id,
        payload: {
          amount: amountDelta,
          awardedAt: target.awardedAt.toISOString(),
          activeBadgeCount: activeBadges + profile.historicalBadgeCount,
          correction: true,
        },
      }).save({ session });

      return { duplicate: false, event: this.formatEvent(correction.toObject()), revokedBadges, affectedAwardedAt: target.awardedAt };
    });
  }

  async getLearnerProgress(userId: string, now = new Date(), username?: string) {
    await this.ensureLearner(userId, username ? { username } : undefined);
    const profile = await this.models.LearnerProfile.findOne({ userId }).lean();
    const day = utcDayRange(now);
    const week = utcWeekWindow(now);
    const month = utcMonthRange(now);

    const [periodSums, solves, badges, streakEvents] = await Promise.all([
      this.models.XPEvent.aggregate<{ _id: string; total: number }>([
        { $match: { userId, awardedAt: { $gte: month.start < week.start ? month.start : week.start } } },
        {
          $facet: {
            daily: [{ $match: { awardedAt: { $gte: day.start, $lt: day.end } } }, { $group: { _id: null, total: { $sum: '$amount' } } }],
            weekly: [{ $match: { awardedAt: { $gte: week.start, $lt: week.end } } }, { $group: { _id: null, total: { $sum: '$amount' } } }],
            monthly: [{ $match: { awardedAt: { $gte: month.start, $lt: month.end } } }, { $group: { _id: null, total: { $sum: '$amount' } } }],
          },
        },
      ]),
      this.models.ChallengeSolve.find({ userId, active: true }).sort({ firstSolvedAt: -1 }).lean(),
      this.models.BadgeGrant.find({ userId, status: 'active' }).sort({ threshold: 1 }).lean(),
      this.models.XPEvent.find({ userId, sourceType: 'dojo_streak_bonus' }).sort({ streakDays: 1 }).lean(),
    ]);

    const facet = (periodSums[0] ?? {}) as unknown as {
      daily?: Array<{ total: number }>;
      weekly?: Array<{ total: number }>;
      monthly?: Array<{ total: number }>;
    };

    return {
      userId,
      displayName: profile?.displayName ?? profile?.username ?? null,
      totalXp: profile?.totalXP ?? 0,
      arenaXp: profile?.arenaXP ?? 0,
      dailyXp: Math.max(0, facet.daily?.[0]?.total ?? 0),
      weeklyXp: Math.max(0, facet.weekly?.[0]?.total ?? 0),
      monthlyXp: Math.max(0, facet.monthly?.[0]?.total ?? 0),
      solved: (profile?.distinctSolvedCount ?? 0) + (profile?.historicalSolveCount ?? 0),
      solvedSlugs: solves.map(solve => solve.challengeSlug),
      activeBadgeCount: profile?.activeBadgeCount ?? 0,
      badges: badges.map(badge => ({
        badgeKey: badge.badgeKey,
        badgeName: badge.badgeName,
        threshold: badge.threshold,
        policyVersion: badge.policyVersion,
        grantedAt: badge.grantedAt,
        evidenceCount: badge.evidence.length,
      })),
      streakMilestones: streakEvents
        .map(event => event.streakDays)
        .filter((days): days is number => typeof days === 'number'),
    };
  }

  async getLearnerXPHistory(userId: string, limit = 50) {
    const bounded = Math.min(100, Math.max(1, limit));
    const events = await this.models.XPEvent.find({ userId })
      .sort({ awardedAt: -1, createdAt: -1 })
      .limit(bounded)
      .lean();
    return { items: events.map(event => this.formatEvent(event)) };
  }

  async getLearnerBadges(userId: string) {
    const active = await this.models.BadgeGrant.find({ userId, status: 'active' }).sort({ threshold: 1 }).lean();
    const activeMap = new Map(active.map(grant => [grant.badgeKey, grant]));
    return {
      policyVersion: POLICY_VERSION,
      badges: BADGE_CATALOG.map(def => {
        const grant = activeMap.get(def.key);
        return {
          badgeKey: def.key,
          badgeName: def.name,
          threshold: def.threshold,
          earned: Boolean(grant),
          grantedAt: grant?.grantedAt ?? null,
          evidence: grant?.evidence ?? [],
        };
      }),
    };
  }

  private formatEvent(event: Record<string, unknown>) {
    return {
      id: String(event._id),
      userId: event.userId,
      amount: event.amount,
      sourceType: event.sourceType,
      producer: event.producer,
      sourceEventId: event.sourceEventId,
      debugResultId: event.debugResultId ?? null,
      challengeSlug: event.challengeSlug ?? null,
      streakDays: event.streakDays ?? null,
      scoringInputs: event.scoringInputs,
      awardedAt: event.awardedAt,
    };
  }
}
