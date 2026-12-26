import { Schema, type Connection, type InferSchemaType, type Model } from 'mongoose';

export const SESSION_STATUSES = [
  'active',
  'pending_evaluation',
  'completed',
  'no_lives',
  'expired',
  'surrendered',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const ATTEMPT_STATUSES = [
  'pending',
  'passed',
  'failed_assertion',
  'failed_compile',
  'failed_resource_limit',
  'infra_error',
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const REWARD_STATUSES = ['available', 'claimed', 'exhausted'] as const;
export type RewardStatus = (typeof REWARD_STATUSES)[number];

const nonNegInt = { type: Number, required: true, min: 0, validate: Number.isSafeInteger } as const;

const fileEntrySchema = new Schema(
  {
    path: { type: String, required: true },
    content: { type: String, default: '' },
  },
  { _id: false, strict: 'throw' },
);

const debugSessionSchema = new Schema(
  {
    userId: { type: String, required: true },
    challengeId: { type: Schema.Types.ObjectId, ref: 'DebugChallenge', required: true },
    challengeSlug: { type: String, required: true },
    revisionId: { type: Schema.Types.ObjectId, ref: 'ChallengeRevision', required: true },
    revisionNumber: { ...nonNegInt, min: 1 },
    status: { type: String, required: true, enum: SESSION_STATUSES, default: 'active' },
    livesRemaining: { ...nonNegInt, max: 3, default: 3 },
    practiceMode: { type: Boolean, required: true, default: false },
    rewardEligible: { type: Boolean, required: true, default: true },
    timeLimitSeconds: { ...nonNegInt, min: 60, max: 300 },
    baseXP: nonNegInt,
    startedAt: { type: Date, required: true },
    deadlineAt: { type: Date, required: true },
    settledAt: { type: Date, default: null },
    stateVersion: { ...nonNegInt, min: 1, default: 1 },
    currentFiles: { type: [fileEntrySchema], required: true, default: [] },
    pendingAttemptId: { type: Schema.Types.ObjectId, ref: 'DebugAttempt', default: null },
    winningAttemptId: { type: Schema.Types.ObjectId, ref: 'DebugAttempt', default: null },
    xpAwarded: { ...nonNegInt, default: 0 },
    xpEventId: { type: Schema.Types.ObjectId, ref: 'XPEvent', default: null },
    appealActiveUntil: { type: Date, default: null },
    anonymizedAt: { type: Date, default: null },
  },
  { collection: 'debug_sessions', timestamps: true, strict: 'throw' },
);

// Enforce at most one active or pending session per learner (D03).
debugSessionSchema.index(
  { userId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['active', 'pending_evaluation'] } },
  },
);
debugSessionSchema.index({ userId: 1, startedAt: -1 });
debugSessionSchema.index({ status: 1, deadlineAt: 1 });

const failedTestSchema = new Schema(
  {
    testId: { type: String, required: true },
    description: { type: String, required: true },
    message: { type: String, required: true },
  },
  { _id: false, strict: 'throw' },
);

const attemptFeedbackSchema = new Schema(
  {
    summary: { type: String, required: true },
    passedTests: nonNegInt,
    totalTests: nonNegInt,
    failedTests: { type: [failedTestSchema], default: [] },
    diagnostics: {
      terminalLogs: { type: [String], default: [] },
      browserLogs: { type: [String], default: [] },
      compilerErrors: { type: [String], default: [] },
    },
  },
  { _id: false, strict: 'throw' },
);

const debugAttemptSchema = new Schema(
  {
    sessionId: { type: Schema.Types.ObjectId, ref: 'DebugSession', required: true },
    userId: { type: String, required: true },
    attemptNo: { ...nonNegInt, min: 1 },
    submittedFiles: { type: [fileEntrySchema], default: null },
    submittedAt: { type: Date, required: true },
    receiptRemainingSeconds: nonNegInt,
    receiptLivesRemaining: { ...nonNegInt, min: 1, max: 3 },
    evaluationStatus: { type: String, required: true, enum: ATTEMPT_STATUSES, default: 'pending' },
    feedback: { type: attemptFeedbackSchema, default: null },
    executionTimeMs: { type: Number, default: null },
    queueTimeMs: { type: Number, default: null },
    memoryBytes: { type: Number, default: null },
    idempotencyKey: { type: String, default: null },
    rawCodePurgedAt: { type: Date, default: null },
    diagnosticsPurgedAt: { type: Date, default: null },
  },
  { collection: 'debug_attempts', timestamps: true, strict: 'throw' },
);
debugAttemptSchema.index({ sessionId: 1, attemptNo: 1 }, { unique: true });
debugAttemptSchema.index(
  { sessionId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
);
debugAttemptSchema.index({ submittedAt: 1 });

const challengeRewardStateSchema = new Schema(
  {
    userId: { type: String, required: true },
    challengeId: { type: Schema.Types.ObjectId, ref: 'DebugChallenge', required: true },
    challengeSlug: { type: String, required: true },
    rewardStatus: { type: String, required: true, enum: REWARD_STATUSES, default: 'available' },
    remainingLives: { ...nonNegInt, max: 3, default: 3 },
    claimedAt: { type: Date, default: null },
    exhaustedAt: { type: Date, default: null },
    winningSessionId: { type: Schema.Types.ObjectId, ref: 'DebugSession', default: null },
    xpEventId: { type: Schema.Types.ObjectId, ref: 'XPEvent', default: null },
  },
  { collection: 'challenge_reward_states', timestamps: true, strict: 'throw' },
);
challengeRewardStateSchema.index({ userId: 1, challengeId: 1 }, { unique: true });

export function arenaModels(connection: Connection) {
  function model<S extends Schema>(name: string, schema: S): Model<InferSchemaType<S>> {
    return (connection.models[name] as Model<InferSchemaType<S>> | undefined)
      ?? connection.model<InferSchemaType<S>>(name, schema);
  }
  return {
    DebugSession: model('DebugSession', debugSessionSchema),
    DebugAttempt: model('DebugAttempt', debugAttemptSchema),
    ChallengeRewardState: model('ChallengeRewardState', challengeRewardStateSchema),
  };
}
