import type { Connection, Types } from 'mongoose';
import { challengeModels } from '../challenges/models.js';
import { ChallengeError, isDigest, record, slugValue, type Difficulty, type StarterFile } from '../challenges/validation.js';
import type { CodeEvaluator } from '../evaluator/types.js';
import type { XPService } from '../progression/service.js';
import { arenaModels } from './models.js';

const MAX_FILE_BYTES = 65_536;
const MAX_EDITABLE_BYTES = 262_144;

function objectId(value: unknown, label = 'session ID'): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) {
    throw new ChallengeError(400, `Invalid ${label}`);
  }
  return value;
}

export interface SessionRealtimePublisher {
  publishSessionEvent(
    sessionId: string,
    eventName: 'session.updated' | 'attempt.evaluated' | 'diagnostics.available' | 'xp.awarded',
    version: number,
    payload: Record<string, unknown>,
  ): Promise<void> | void;
}

export interface ArenaServiceHooks {
  onWinSettled?: (awardedAt: Date) => Promise<void>;
  realtime?: SessionRealtimePublisher;
}

function validateSubmittedFiles(raw: unknown, editablePaths: string[]): StarterFile[] {
  const body = record(raw, ['files', 'code']);
  let filesInput: StarterFile[];
  if (body.files !== undefined) {
    if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > 32) {
      throw new ChallengeError(422, 'Provide 1 to 32 editable files');
    }
    filesInput = body.files.map(item => {
      const entry = record(item, ['path', 'content']);
      if (typeof entry.path !== 'string' || typeof entry.content !== 'string') {
        throw new ChallengeError(422, 'Invalid submitted file entry');
      }
      if (/[\uD800-\uDFFF]/u.test(entry.content)) {
        throw new ChallengeError(422, 'Invalid UTF-8 file content');
      }
      return { path: entry.path, content: entry.content };
    });
  } else if (typeof body.code === 'string') {
    if (editablePaths.length !== 1) {
      throw new ChallengeError(422, 'Supply files array for multi-file challenges');
    }
    if (/[\uD800-\uDFFF]/u.test(body.code)) {
      throw new ChallengeError(422, 'Invalid UTF-8 file content');
    }
    filesInput = [{ path: editablePaths[0]!, content: body.code }];
  } else {
    throw new ChallengeError(400, 'Provide files or code');
  }

  const allowed = new Set(editablePaths);
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const file of filesInput) {
    if (!allowed.has(file.path)) {
      throw new ChallengeError(422, `Path is not editable: ${file.path}`);
    }
    if (seen.has(file.path)) {
      throw new ChallengeError(422, `Duplicate submitted path: ${file.path}`);
    }
    seen.add(file.path);
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw new ChallengeError(413, `File exceeds 64 KiB limit: ${file.path}`);
    }
    totalBytes += bytes;
  }

  if (totalBytes > MAX_EDITABLE_BYTES) {
    throw new ChallengeError(413, 'Submitted files exceed 256 KiB total');
  }
  return filesInput;
}

export class DebuggingService {
  readonly models;
  private readonly challenges;

  constructor(
    private readonly db: Connection,
    private readonly evaluator: CodeEvaluator,
    private readonly xpService: XPService,
    private readonly hooks: ArenaServiceHooks = {},
  ) {
    this.models = arenaModels(db);
    this.challenges = challengeModels(db);
  }

  async initialize(): Promise<void> {
    try {
      await Promise.all(Object.values(this.models).map(model => model.init()));
    } catch {
      throw new Error('Arena session storage initialization failed. Check collection and index permissions.');
    }
  }

  private async recoverStuckPending(sessionDoc: InstanceType<typeof this.models.DebugSession>, now = new Date()) {
    if (sessionDoc.status !== 'pending_evaluation' || !sessionDoc.pendingAttemptId) return sessionDoc;
    const attempt = await this.models.DebugAttempt.findById(sessionDoc.pendingAttemptId);
    // Recover only if pending longer than 30 seconds (well past the 3s evaluation cutoff).
    if (!attempt || attempt.evaluationStatus !== 'pending' || now.getTime() - attempt.submittedAt.getTime() < 30_000) {
      return sessionDoc;
    }
    return this.db.transaction(async dbSession => {
      const liveSession = await this.models.DebugSession.findById(sessionDoc._id).session(dbSession);
      const liveAttempt = await this.models.DebugAttempt.findById(attempt._id).session(dbSession);
      if (!liveSession || !liveAttempt || liveSession.status !== 'pending_evaluation' || liveAttempt.evaluationStatus !== 'pending') {
        return liveSession ?? sessionDoc;
      }
      liveAttempt.evaluationStatus = 'infra_error';
      liveAttempt.feedback = {
        summary: 'Evaluation timed out before settling. No heart was deducted.',
        passedTests: 0,
        totalTests: 0,
        failedTests: [],
        diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Evaluation recovery'] },
      } as unknown as typeof liveAttempt.feedback;
      await liveAttempt.save({ session: dbSession });

      liveSession.pendingAttemptId = null;
      liveSession.status = now.getTime() >= liveSession.deadlineAt.getTime() ? 'expired' : 'active';
      if (liveSession.status === 'expired') {
        liveSession.settledAt = liveSession.deadlineAt;
        liveSession.xpAwarded = 0;
      }
      liveSession.stateVersion += 1;
      await liveSession.save({ session: dbSession });
      return liveSession;
    });
  }

  private async expireIfPastDeadline(sessionDoc: InstanceType<typeof this.models.DebugSession>, now = new Date()) {
    const recovered = await this.recoverStuckPending(sessionDoc, now);
    sessionDoc = recovered;
    if (sessionDoc.status === 'active' && now.getTime() >= sessionDoc.deadlineAt.getTime()) {
      const updated = await this.models.DebugSession.findOneAndUpdate(
        { _id: sessionDoc._id, status: 'active', stateVersion: sessionDoc.stateVersion },
        { $set: { status: 'expired', settledAt: sessionDoc.deadlineAt, xpAwarded: 0 }, $inc: { stateVersion: 1 } },
        { returnDocument: 'after' },
      );
      if (updated) {
        await this.publishSessionUpdated(updated);
        return updated;
      }
      return (await this.models.DebugSession.findById(sessionDoc._id)) ?? sessionDoc;
    }
    return sessionDoc;
  }

  async getRewardStates(userId: string) {
    const docs = await this.models.ChallengeRewardState.find({ userId }).lean();
    return {
      items: docs.map(doc => ({
        challengeId: String(doc.challengeId),
        challengeSlug: doc.challengeSlug,
        rewardStatus: doc.rewardStatus,
        remainingLives: doc.remainingLives,
        claimedAt: doc.claimedAt ?? null,
        exhaustedAt: doc.exhaustedAt ?? null,
      })),
    };
  }

  async startSession(userId: string, rawBody: unknown, username?: string) {
    const body = record(rawBody, ['challengeSlug', 'slug']);
    const slug = slugValue(body.challengeSlug ?? body.slug);

    // Lazily expire any elapsed active session so the learner can immediately start a new run.
    const existingActive = await this.models.DebugSession.findOne({
      userId,
      status: { $in: ['active', 'pending_evaluation'] },
    });
    if (existingActive) {
      const checked = await this.expireIfPastDeadline(existingActive);
      if (checked.status === 'active' || checked.status === 'pending_evaluation') {
        throw new ChallengeError(409, 'An active debug session is already in progress');
      }
    }

    const challenge = await this.challenges.Challenge.findOne({
      slug,
      currentPublishedRevision: { $ne: null },
    }).lean();
    if (!challenge?.currentPublishedRevision) {
      throw new ChallengeError(404, 'Challenge resource unavailable');
    }

    const revision = await this.challenges.Revision.findOne({
      _id: challenge.currentPublishedRevision,
      challenge: challenge._id,
      publishedAt: { $ne: null },
    }).lean();
    if (!revision || !isDigest(revision.content.runtimeDigest) || revision.certification?.runtimeDigest !== revision.content.runtimeDigest) {
      throw new ChallengeError(404, 'Challenge resource unavailable');
    }

    const editableSet = new Set(revision.content.editablePaths);
    const currentFiles = revision.content.starterFiles
      .filter(file => editableSet.has(file.path))
      .map(file => ({ path: file.path, content: file.content }));

    const startedAt = new Date();
    const deadlineAt = new Date(startedAt.getTime() + revision.content.timeLimitSeconds * 1000);

    await this.xpService.ensureLearner(userId, username ? { username } : undefined);

    const rewardState = await this.models.ChallengeRewardState.findOneAndUpdate(
      { userId, challengeId: challenge._id },
      {
        $setOnInsert: {
          userId,
          challengeId: challenge._id,
          challengeSlug: challenge.slug,
          rewardStatus: 'available',
          remainingLives: 3,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );

    const rewardEligible =
      rewardState.rewardStatus === 'available' && rewardState.remainingLives > 0;
    const practiceMode = !rewardEligible;
    const initialLives = rewardEligible ? rewardState.remainingLives : 3;

    const sessionDoc = new this.models.DebugSession({
      userId,
      challengeId: challenge._id,
      challengeSlug: challenge.slug,
      revisionId: revision._id,
      revisionNumber: revision.revisionNumber,
      status: 'active',
      livesRemaining: initialLives,
      practiceMode,
      rewardEligible,
      timeLimitSeconds: revision.content.timeLimitSeconds,
      baseXP: revision.content.baseXP,
      startedAt,
      deadlineAt,
      stateVersion: 1,
      currentFiles,
    });
    await sessionDoc.save();

    await this.publishSessionUpdated(sessionDoc);

    return {
      ...this.formatSession(sessionDoc.toObject()),
      rewardStatus: rewardState.rewardStatus,
      rewardRemainingLives: rewardState.remainingLives,
      serverTime: new Date().toISOString(),
      challenge: this.formatPublicChallenge(challenge.slug, revision),
    };
  }

  private formatPublicChallenge(
    slug: string,
    revision: {
      _id: unknown;
      revisionNumber: number;
      content: {
        title: string;
        technology: string;
        difficulty: string;
        description: string;
        prompt: string;
        expectedBehavior: string[];
        starterFiles: Array<{ path: string; content: string }>;
        editablePaths: string[];
        terminalLogs: string[];
        browserLogs: string[];
        baseXP: number;
        timeLimitSeconds: number;
        guidance?: unknown;
      };
    },
  ) {
    return {
      slug,
      revisionId: String(revision._id),
      revisionNumber: revision.revisionNumber,
      title: revision.content.title,
      technology: revision.content.technology,
      difficulty: revision.content.difficulty as Difficulty,
      description: revision.content.description,
      prompt: revision.content.prompt,
      expectedBehavior: revision.content.expectedBehavior,
      starterFiles: revision.content.starterFiles,
      editablePaths: revision.content.editablePaths,
      terminalLogs: revision.content.terminalLogs,
      browserLogs: revision.content.browserLogs,
      baseXP: revision.content.baseXP,
      timeLimitSeconds: revision.content.timeLimitSeconds,
      ...(revision.content.guidance ? { guidance: revision.content.guidance } : {}),
    };
  }

  async getActiveSession(userId: string) {
    const active = await this.models.DebugSession.findOne({
      userId,
      status: { $in: ['active', 'pending_evaluation'] },
    });
    if (!active) {
      throw new ChallengeError(404, 'No active debug session');
    }
    const checked = await this.expireIfPastDeadline(active);
    if (checked.status !== 'active' && checked.status !== 'pending_evaluation') {
      throw new ChallengeError(404, 'No active debug session');
    }
    const [attempts, revision] = await Promise.all([
      this.models.DebugAttempt.find({ sessionId: checked._id }).sort({ attemptNo: 1 }).lean(),
      this.challenges.Revision.findById(checked.revisionId).lean(),
    ]);
    return {
      ...this.formatSession(checked.toObject()),
      serverTime: new Date().toISOString(),
      attempts: attempts.map(a => this.formatAttempt(a)),
      ...(revision ? { challenge: this.formatPublicChallenge(checked.challengeSlug, revision) } : {}),
    };
  }

  async getSession(userId: string, sessionId: string) {
    const doc = await this.models.DebugSession.findById(objectId(sessionId));
    if (!doc) {
      throw new ChallengeError(404, 'Debug session not found');
    }
    if (doc.userId !== userId) {
      throw new ChallengeError(403, 'Forbidden');
    }
    const checked = await this.expireIfPastDeadline(doc);
    const [attempts, revision] = await Promise.all([
      this.models.DebugAttempt.find({ sessionId: checked._id }).sort({ attemptNo: 1 }).lean(),
      this.challenges.Revision.findById(checked.revisionId).lean(),
    ]);
    return {
      ...this.formatSession(checked.toObject()),
      serverTime: new Date().toISOString(),
      attempts: attempts.map(a => this.formatAttempt(a)),
      ...(revision ? { challenge: this.formatPublicChallenge(checked.challengeSlug, revision) } : {}),
    };
  }

  async listUserSessions(userId: string, limit = 20) {
    const bounded = Math.min(100, Math.max(1, limit));
    const docs = await this.models.DebugSession.find({ userId })
      .sort({ startedAt: -1 })
      .limit(bounded)
      .lean();
    return {
      items: docs.map(doc => this.formatSession(doc)),
    };
  }

  async surrenderSession(userId: string, sessionId: string) {
    const id = objectId(sessionId);
    const doc = await this.models.DebugSession.findById(id);
    if (!doc) {
      throw new ChallengeError(404, 'Debug session not found');
    }
    if (doc.userId !== userId) {
      throw new ChallengeError(403, 'Forbidden');
    }
    if (doc.status === 'pending_evaluation') {
      throw new ChallengeError(409, 'Cannot surrender while an attempt is being evaluated');
    }
    if (doc.status !== 'active') {
      throw new ChallengeError(409, `Session is already ${doc.status}`);
    }

    const now = new Date();
    const nextStatus = now.getTime() >= doc.deadlineAt.getTime() ? 'expired' : 'surrendered';
    const updated = await this.models.DebugSession.findOneAndUpdate(
      { _id: doc._id, status: 'active', stateVersion: doc.stateVersion },
      { $set: { status: nextStatus, settledAt: now, xpAwarded: 0 }, $inc: { stateVersion: 1 } },
      { returnDocument: 'after' },
    );
    if (!updated) {
      throw new ChallengeError(409, 'Session state changed concurrently');
    }

    await this.publishSessionUpdated(updated);
    return {
      ...this.formatSession(updated.toObject()),
      serverTime: new Date().toISOString(),
    };
  }

  async submitAttempt(userId: string, sessionId: string, rawBody: unknown, rawIdempotencyKey?: string) {
    const receivedAt = new Date();
    const id = objectId(sessionId);
    const idempotencyKey = typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim()
      ? rawIdempotencyKey.trim().slice(0, 128)
      : null;

    const sessionPrecheck = await this.models.DebugSession.findById(id);
    if (!sessionPrecheck) {
      throw new ChallengeError(404, 'Debug session not found');
    }
    if (sessionPrecheck.userId !== userId) {
      throw new ChallengeError(403, 'Forbidden');
    }

    if (idempotencyKey) {
      const replay = await this.models.DebugAttempt.findOne({ sessionId: id, idempotencyKey }).lean();
      if (replay) {
        if (replay.evaluationStatus === 'pending') {
          throw new ChallengeError(409, 'Attempt evaluation already in progress');
        }
        const currentSession = await this.models.DebugSession.findById(id).lean();
        return {
          duplicate: true,
          session: this.formatSession(currentSession!),
          attempt: this.formatAttempt(replay),
          serverTime: new Date().toISOString(),
        };
      }
    }

    if (sessionPrecheck.status === 'pending_evaluation') {
      throw new ChallengeError(409, 'Another attempt is currently pending evaluation');
    }
    if (sessionPrecheck.status !== 'active') {
      throw new ChallengeError(409, `Session is already ${sessionPrecheck.status}`);
    }

    // Strict deadline admission (D02): strictly before deadlineAt.
    if (receivedAt.getTime() >= sessionPrecheck.deadlineAt.getTime()) {
      await this.expireIfPastDeadline(sessionPrecheck, receivedAt);
      throw new ChallengeError(409, 'Submission deadline has expired');
    }

    const revision = await this.challenges.Revision.findById(sessionPrecheck.revisionId).lean();
    const suite = await this.challenges.TestSuite.findOne({ revision: sessionPrecheck.revisionId }).lean();
    if (!revision || !revision.publishedAt || !isDigest(revision.content.runtimeDigest)
        || revision.certification?.runtimeDigest !== revision.content.runtimeDigest || !suite) {
      throw new ChallengeError(503, 'Challenge evaluation data unavailable');
    }

    const submittedFiles = validateSubmittedFiles(rawBody, revision.content.editablePaths);
    const receiptRemainingSeconds = Math.max(
      0,
      Math.floor((sessionPrecheck.deadlineAt.getTime() - receivedAt.getTime()) / 1000),
    );

    const admission = await this.db.transaction(async dbSession => {
      const liveSession = await this.models.DebugSession.findById(id).session(dbSession);
      if (!liveSession) throw new ChallengeError(404, 'Debug session not found');
      if (liveSession.status !== 'active') {
        throw new ChallengeError(409, `Session is ${liveSession.status}`);
      }
      const attemptCount = await this.models.DebugAttempt.countDocuments({ sessionId: id }).session(dbSession);
      const attempt = new this.models.DebugAttempt({
        sessionId: liveSession._id,
        userId,
        attemptNo: attemptCount + 1,
        submittedFiles,
        submittedAt: receivedAt,
        receiptRemainingSeconds,
        receiptLivesRemaining: liveSession.livesRemaining,
        evaluationStatus: 'pending',
        idempotencyKey,
      });
      await attempt.save({ session: dbSession });

      liveSession.status = 'pending_evaluation';
      liveSession.pendingAttemptId = attempt._id;
      liveSession.currentFiles = submittedFiles as unknown as typeof liveSession.currentFiles;
      liveSession.stateVersion += 1;
      await liveSession.save({ session: dbSession });

      return { attemptId: attempt._id, attemptNo: attempt.attemptNo };
    });

    const evalResult = await this.evaluator.evaluate({
      sessionId: id,
      attemptId: admission.attemptId.toHexString(),
      challengeSlug: sessionPrecheck.challengeSlug,
      revisionId: String(revision._id),
      difficulty: revision.content.difficulty as Difficulty,
      runtimeDigest: revision.content.runtimeDigest,
      starterFiles: revision.content.starterFiles.map(f => ({ path: f.path, content: f.content })),
      editablePaths: revision.content.editablePaths,
      submittedFiles,
      testCases: suite.cases.map(c => ({ testId: c.testId, description: c.description, testScript: c.testScript })),
    }).catch(() => ({
      verdict: 'infra_error' as const,
      passedTests: 0,
      totalTests: suite.cases.length,
      failedTests: [],
      diagnostics: { terminalLogs: [], browserLogs: [], compilerErrors: ['Evaluator unavailable'] },
      executionTimeMs: 0,
      queueTimeMs: 0,
      memoryBytes: 0,
    }));

    const settled = await this.db.transaction(async dbSession => {
      const liveSession = await this.models.DebugSession.findById(id).session(dbSession);
      const attempt = await this.models.DebugAttempt.findById(admission.attemptId).session(dbSession);
      if (!liveSession || !attempt) throw new ChallengeError(404, 'Session or attempt missing');

      if (attempt.evaluationStatus !== 'pending') {
        return {
          alreadySettled: true,
          session: liveSession.toObject(),
          attempt: attempt.toObject(),
          xpAward: null,
        };
      }

      const settledAt = new Date();
      attempt.evaluationStatus = evalResult.verdict;
      attempt.executionTimeMs = evalResult.executionTimeMs;
      attempt.queueTimeMs = evalResult.queueTimeMs;
      attempt.memoryBytes = evalResult.memoryBytes;
      attempt.feedback = {
        summary: evalResult.verdict === 'passed'
          ? `All ${evalResult.totalTests} test(s) passed.`
          : evalResult.verdict === 'infra_error'
            ? 'Evaluation service experienced a temporary fault. No heart was deducted.'
            : `${evalResult.passedTests}/${evalResult.totalTests} test(s) passed.`,
        passedTests: evalResult.passedTests,
        totalTests: evalResult.totalTests,
        failedTests: evalResult.failedTests,
        diagnostics: evalResult.diagnostics,
      } as unknown as typeof attempt.feedback;
      await attempt.save({ session: dbSession });

      let xpAward: {
        xpEventId: string | null;
        amount: number;
        baseXP: number;
        timeBonus: number;
        livesBonus: number;
        newlyGrantedBadges: string[];
        practiceMode: boolean;
        rewardStatus: 'available' | 'claimed' | 'exhausted';
      } | null = null;

      if (evalResult.verdict === 'infra_error') {
        liveSession.pendingAttemptId = null;
        liveSession.status = settledAt.getTime() >= liveSession.deadlineAt.getTime() ? 'expired' : 'active';
        if (liveSession.status === 'expired') {
          liveSession.settledAt = settledAt;
          liveSession.xpAwarded = 0;
        }
        liveSession.stateVersion += 1;
        await liveSession.save({ session: dbSession });
      } else if (evalResult.verdict === 'passed') {
        const timeBonus = attempt.receiptRemainingSeconds;
        const livesBonus = 50 * attempt.receiptLivesRemaining;
        const potentialXP = liveSession.baseXP + timeBonus + livesBonus;

        let claimedReward = null;
        if (!liveSession.practiceMode) {
          claimedReward = await this.models.ChallengeRewardState.findOneAndUpdate(
            {
              userId,
              challengeId: liveSession.challengeId,
              rewardStatus: 'available',
              remainingLives: { $gt: 0 },
            },
            {
              $set: {
                rewardStatus: 'claimed',
                claimedAt: settledAt,
                winningSessionId: liveSession._id,
              },
            },
            { session: dbSession, returnDocument: 'after' },
          );
        }

        const awardXP = Boolean(claimedReward);
        const earnedXP = awardXP ? potentialXP : 0;

        const win = await this.xpService.recordArenaWin(
          {
            userId,
            sessionId: liveSession._id as Types.ObjectId,
            attemptId: attempt._id as Types.ObjectId,
            challengeId: liveSession.challengeId as Types.ObjectId,
            challengeSlug: liveSession.challengeSlug,
            revisionId: liveSession.revisionId as Types.ObjectId,
            baseXP: awardXP ? liveSession.baseXP : 0,
            remainingSeconds: attempt.receiptRemainingSeconds,
            remainingHearts: attempt.receiptLivesRemaining,
            earnedXP,
            awardedAt: settledAt,
            awardXP,
          },
          dbSession,
        );

        if (claimedReward && win.xpEvent) {
          await this.models.ChallengeRewardState.updateOne(
            { _id: claimedReward._id },
            { $set: { xpEventId: win.xpEvent._id } },
            { session: dbSession },
          );
        }

        const currentReward = claimedReward
          ?? await this.models.ChallengeRewardState.findOne({
            userId,
            challengeId: liveSession.challengeId,
          }).session(dbSession);

        liveSession.status = 'completed';
        liveSession.settledAt = settledAt;
        liveSession.pendingAttemptId = null;
        liveSession.winningAttemptId = attempt._id;
        liveSession.xpAwarded = earnedXP;
        liveSession.xpEventId = win.xpEvent?._id ?? null;
        liveSession.stateVersion += 1;
        await liveSession.save({ session: dbSession });

        xpAward = {
          xpEventId: win.xpEvent ? win.xpEvent.id : null,
          amount: earnedXP,
          baseXP: awardXP ? liveSession.baseXP : 0,
          timeBonus: awardXP ? timeBonus : 0,
          livesBonus: awardXP ? livesBonus : 0,
          newlyGrantedBadges: win.newlyGrantedBadges,
          practiceMode: !awardXP,
          rewardStatus: (currentReward?.rewardStatus ?? (awardXP ? 'claimed' : 'claimed')) as 'available' | 'claimed' | 'exhausted',
        };
      } else {
        const nextLives = Math.max(0, liveSession.livesRemaining - 1);
        liveSession.livesRemaining = nextLives;
        liveSession.pendingAttemptId = null;
        if (!liveSession.practiceMode) {
          const updatedReward = await this.models.ChallengeRewardState.findOneAndUpdate(
            {
              userId,
              challengeId: liveSession.challengeId,
              rewardStatus: 'available',
              remainingLives: { $gt: 0 },
            },
            {
              $inc: { remainingLives: -1 },
            },
            { session: dbSession, returnDocument: 'after' },
          );
          if (updatedReward && updatedReward.remainingLives <= 0) {
            await this.models.ChallengeRewardState.updateOne(
              { _id: updatedReward._id, rewardStatus: 'available' },
              {
                $set: {
                  remainingLives: 0,
                  rewardStatus: 'exhausted',
                  exhaustedAt: settledAt,
                },
              },
              { session: dbSession },
            );
          }
        }
        if (nextLives === 0) {
          liveSession.status = 'no_lives';
          liveSession.settledAt = settledAt;
          liveSession.xpAwarded = 0;
        } else if (settledAt.getTime() >= liveSession.deadlineAt.getTime()) {
          liveSession.status = 'expired';
          liveSession.settledAt = settledAt;
          liveSession.xpAwarded = 0;
        } else {
          liveSession.status = 'active';
        }
        liveSession.stateVersion += 1;
        await liveSession.save({ session: dbSession });
      }

      return {
        alreadySettled: false,
        session: liveSession.toObject(),
        attempt: attempt.toObject(),
        xpAward,
      };
    });

    if (!settled.alreadySettled) {
      if (settled.xpAward && this.hooks.onWinSettled) {
        await this.hooks.onWinSettled(settled.session.settledAt ?? new Date());
      }
      await this.publishSettlementEvents(id, settled.session, settled.attempt, settled.xpAward);
    }

    return {
      duplicate: false,
      session: this.formatSession(settled.session),
      attempt: this.formatAttempt(settled.attempt),
      ...(settled.xpAward ? { xpAward: settled.xpAward } : {}),
      serverTime: new Date().toISOString(),
    };
  }

  private async publishSessionUpdated(sessionDoc: { _id: unknown; status: string; livesRemaining: number; deadlineAt: Date; stateVersion: number; xpAwarded: number }) {
    if (!this.hooks.realtime) return;
    await this.hooks.realtime.publishSessionEvent(String(sessionDoc._id), 'session.updated', sessionDoc.stateVersion, {
      status: sessionDoc.status,
      livesRemaining: sessionDoc.livesRemaining,
      deadlineAt: sessionDoc.deadlineAt.toISOString(),
      xpAwarded: sessionDoc.xpAwarded,
    });
  }

  private async publishSettlementEvents(
    sessionId: string,
    sessionObj: Record<string, unknown>,
    attemptObj: Record<string, unknown>,
    xpAward: { xpEventId: string | null; amount: number; baseXP: number; timeBonus: number; livesBonus: number; newlyGrantedBadges: string[]; practiceMode?: boolean; rewardStatus?: string } | null,
  ) {
    if (!this.hooks.realtime) return;
    const version = Number(sessionObj.stateVersion);
    const feedback = attemptObj.feedback as {
      summary?: string;
      passedTests?: number;
      totalTests?: number;
      failedTests?: unknown[];
      diagnostics?: { terminalLogs?: string[]; browserLogs?: string[]; compilerErrors?: string[] };
    } | null;

    await this.hooks.realtime.publishSessionEvent(sessionId, 'attempt.evaluated', version, {
      attemptId: String(attemptObj._id),
      attemptNo: attemptObj.attemptNo,
      verdict: attemptObj.evaluationStatus,
      summary: feedback?.summary ?? '',
      passedTests: feedback?.passedTests ?? 0,
      totalTests: feedback?.totalTests ?? 0,
      failedTests: feedback?.failedTests ?? [],
    });

    if (feedback?.diagnostics) {
      await this.hooks.realtime.publishSessionEvent(sessionId, 'diagnostics.available', version, {
        attemptId: String(attemptObj._id),
        terminalLogs: feedback.diagnostics.terminalLogs ?? [],
        browserLogs: feedback.diagnostics.browserLogs ?? [],
        compilerErrors: feedback.diagnostics.compilerErrors ?? [],
      });
    }

    await this.hooks.realtime.publishSessionEvent(sessionId, 'session.updated', version, {
      status: sessionObj.status,
      livesRemaining: sessionObj.livesRemaining,
      deadlineAt: (sessionObj.deadlineAt as Date).toISOString(),
      xpAwarded: sessionObj.xpAwarded,
    });

    if (xpAward) {
      await this.hooks.realtime.publishSessionEvent(sessionId, 'xp.awarded', version, {
        awardId: xpAward.xpEventId,
        amount: xpAward.amount,
        baseXP: xpAward.baseXP,
        timeBonus: xpAward.timeBonus,
        livesBonus: xpAward.livesBonus,
        newlyGrantedBadges: xpAward.newlyGrantedBadges,
      });
    }
  }

  private formatSession(doc: Record<string, unknown>) {
    return {
      id: String(doc._id),
      userId: doc.userId,
      challengeId: String(doc.challengeId),
      challengeSlug: doc.challengeSlug,
      revisionId: String(doc.revisionId),
      revisionNumber: doc.revisionNumber,
      status: doc.status,
      livesRemaining: doc.livesRemaining,
      practiceMode: Boolean(doc.practiceMode),
      rewardEligible: doc.rewardEligible !== false,
      timeLimitSeconds: doc.timeLimitSeconds,
      baseXP: doc.baseXP,
      startedAt: doc.startedAt,
      deadlineAt: doc.deadlineAt,
      settledAt: doc.settledAt ?? null,
      stateVersion: doc.stateVersion,
      currentFiles: doc.currentFiles ?? [],
      winningAttemptId: doc.winningAttemptId ? String(doc.winningAttemptId) : null,
      xpAwarded: doc.xpAwarded ?? 0,
    };
  }

  private formatAttempt(doc: Record<string, unknown>) {
    return {
      id: String(doc._id),
      sessionId: String(doc.sessionId),
      attemptNo: doc.attemptNo,
      submittedAt: doc.submittedAt,
      receiptRemainingSeconds: doc.receiptRemainingSeconds,
      receiptLivesRemaining: doc.receiptLivesRemaining,
      evaluationStatus: doc.evaluationStatus,
      feedback: doc.feedback ?? null,
      executionTimeMs: doc.executionTimeMs ?? null,
      queueTimeMs: doc.queueTimeMs ?? null,
      memoryBytes: doc.memoryBytes ?? null,
    };
  }
}
