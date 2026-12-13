import { createHash } from 'node:crypto';
import type { Connection } from 'mongoose';
import { arenaModels } from '../arena/models.js';
import { ChallengeError } from '../challenges/validation.js';
import { DAILY_LEADERBOARD_LOCK, leaderboardModels } from '../leaderboard/models.js';
import { progressionModels } from '../progression/models.js';

export const DIAGNOSTICS_RETENTION_DAYS = 14;
export const RAW_CODE_RETENTION_DAYS = 30;
export const SCORING_EVIDENCE_RETENTION_DAYS = 730;

const DAY_MS = 86_400_000;

function userIdDigest(userId: string): string {
  return createHash('sha256').update(userId).digest('hex');
}

export class RetentionService {
  private readonly arena;
  private readonly progression;
  private readonly leaderboards;

  constructor(private readonly db: Connection) {
    this.arena = arenaModels(db);
    this.progression = progressionModels(db);
    this.leaderboards = leaderboardModels(db);
  }

  async runRetentionPass(now = new Date()) {
    const diagCutoff = new Date(now.getTime() - DIAGNOSTICS_RETENTION_DAYS * DAY_MS);
    const rawCodeCutoff = new Date(now.getTime() - RAW_CODE_RETENTION_DAYS * DAY_MS);
    const evidenceCutoff = new Date(now.getTime() - SCORING_EVIDENCE_RETENTION_DAYS * DAY_MS);

    const activeAppealSessions = await this.arena.DebugSession.find({
      appealActiveUntil: { $gt: now },
    }).select({ _id: 1, userId: 1 }).lean();
    const appealedSessionIds = activeAppealSessions.map(s => s._id);
    const appealedUserIds = new Set(activeAppealSessions.map(s => s.userId));

    const diagResult = await this.arena.DebugAttempt.updateMany(
      {
        submittedAt: { $lt: diagCutoff },
        diagnosticsPurgedAt: null,
        sessionId: { $nin: appealedSessionIds },
      },
      {
        $set: { feedback: null, diagnosticsPurgedAt: now },
      },
    );

    const rawCodeResult = await this.arena.DebugAttempt.updateMany(
      {
        submittedAt: { $lt: rawCodeCutoff },
        rawCodePurgedAt: null,
        sessionId: { $nin: appealedSessionIds },
      },
      {
        $set: { submittedFiles: null, rawCodePurgedAt: now },
      },
    );

    // Compact XP events older than two academic years into openingBalanceXP while preserving account totals.
    const oldEvents = await this.progression.XPEvent.find({
      awardedAt: { $lt: evidenceCutoff },
      compactedAt: null,
    }).lean();

    const byUser = new Map<string, unknown[]>();
    for (const ev of oldEvents) {
      if (appealedUserIds.has(ev.userId)) continue;
      const bucket = byUser.get(ev.userId) ?? [];
      bucket.push(ev._id);
      byUser.set(ev.userId, bucket);
    }

    let compactedEvents = 0;
    for (const [userId, eventIds] of byUser.entries()) {
      compactedEvents += await this.db.transaction(async session => {
        const pending = await this.progression.XPEvent.find({
          _id: { $in: eventIds }, compactedAt: null,
        }).select({ amount: 1 }).session(session).lean();
        if (!pending.length) return 0;
        await this.progression.LearnerProfile.updateOne(
          { userId },
          { $inc: { openingBalanceXP: pending.reduce((total, event) => total + event.amount, 0) } },
          { session },
        );
        const res = await this.progression.XPEvent.updateMany(
          { _id: { $in: pending.map(event => event._id) } },
          { $set: { compactedAt: now } },
          { session },
        );
        return res.modifiedCount;
      });
    }

    return {
      asOf: now.toISOString(),
      purgedDiagnostics: diagResult.modifiedCount,
      purgedRawSubmissions: rawCodeResult.modifiedCount,
      compactedEvidenceEvents: compactedEvents,
    };
  }

  async eraseLearner(userId: string, reason = 'user_erasure_request') {
    if (!userId.trim()) {
      throw new ChallengeError(400, 'Invalid userId');
    }
    const now = new Date();
    const hash = userIdDigest(userId);
    const anonymizedId = `erased:${hash.slice(0, 24)}`;

    await this.db.transaction(async session => {
      // A concurrent daily publication must retry its roster read after this erasure.
      await this.leaderboards.SchedulerLock.updateOne(
        { lockKey: DAILY_LEADERBOARD_LOCK }, { $inc: { privacyRevision: 1 } }, { session },
      );
      await this.leaderboards.LeaderboardSnapshotEntry.updateMany(
        { userId }, { $set: { userId: anonymizedId, displayName: 'Erased learner' } }, { session },
      );
      await this.leaderboards.WeeklySnapshot.updateMany(
        { 'entries.userId': userId },
        { $pull: { entries: { userId } } },
        { session },
      );
      await this.progression.ErasureTombstone.updateOne(
        { userIdHash: hash },
        { $set: { erasedAt: now, reason } },
        { upsert: true, session },
      );

      await this.progression.LearnerProfile.updateOne(
        { userId },
        {
          $set: {
            username: null,
            displayName: null,
            profileImage: null,
            eligible: false,
            erasedAt: now,
          },
        },
        { session },
      );

      await this.arena.DebugAttempt.updateMany(
        { userId },
        {
          $set: {
            userId: anonymizedId,
            submittedFiles: null,
            feedback: null,
            rawCodePurgedAt: now,
            diagnosticsPurgedAt: now,
          },
        },
        { session },
      );

      await this.arena.DebugSession.updateMany(
        { userId, status: { $in: ['active', 'pending_evaluation'] } },
        {
          $set: {
            status: 'surrendered',
            settledAt: now,
            pendingAttemptId: null,
            xpAwarded: 0,
          },
          $inc: { stateVersion: 1 },
        },
        { session },
      );

      await this.arena.DebugSession.updateMany(
        { userId },
        {
          $set: {
            userId: anonymizedId,
            currentFiles: [],
            anonymizedAt: now,
          },
        },
        { session },
      );

      await this.progression.XPEvent.updateMany(
        { userId },
        { $set: { userId: anonymizedId, anonymizedAt: now } },
        { session },
      );

      await this.progression.BadgeGrant.updateMany(
        { userId },
        { $set: { userId: anonymizedId } },
        { session },
      );

      await this.progression.ChallengeSolve.updateMany(
        { userId },
        { $set: { userId: anonymizedId } },
        { session },
      );

      await new this.progression.OutboxEvent({
        eventType: 'learner.erased',
        userId,
        payload: { erasedAt: now.toISOString(), anonymizedId },
      }).save({ session });
    });

    return { userId, erased: true, anonymizedId, erasedAt: now.toISOString() };
  }

  async reapplyErasures(): Promise<{ reappliedCount: number }> {
    const tombstones = await this.progression.ErasureTombstone.find().lean();
    if (tombstones.length === 0) return { reappliedCount: 0 };

    const tombstoneHashes = new Set(tombstones.map(t => t.userIdHash));
    const profiles = await this.progression.LearnerProfile.find({ eligible: true }).select({ userId: 1 }).lean();

    let reappliedCount = 0;
    for (const profile of profiles) {
      if (tombstoneHashes.has(userIdDigest(profile.userId))) {
        await this.eraseLearner(profile.userId, 'post_restore_reapplication');
        reappliedCount += 1;
      }
    }
    return { reappliedCount };
  }
}
