import { Schema, type Connection, type InferSchemaType, type Model } from 'mongoose';

export const XP_SOURCE_TYPES = ['debug_arena', 'workspace', 'dojo', 'dojo_streak_bonus', 'correction'] as const;
export type XPSourceType = (typeof XP_SOURCE_TYPES)[number];

export const XP_PRODUCERS = ['arena', 'workspace', 'dojo', 'admin'] as const;
export type XPProducer = (typeof XP_PRODUCERS)[number];

export const BADGE_CATALOG = [
  { key: 'first-fix', name: 'First Fix', threshold: 1 },
  { key: 'five-fixes', name: 'Five Fixes', threshold: 5 },
  { key: 'ten-fixes', name: 'Ten Fixes', threshold: 10 },
] as const;

export type BadgeKey = (typeof BADGE_CATALOG)[number]['key'];

const safeInt = { type: Number, required: true, validate: Number.isSafeInteger } as const;
const nonNegInt = { type: Number, required: true, min: 0, validate: Number.isSafeInteger } as const;

const learnerProfileSchema = new Schema(
  {
    userId: { type: String, required: true },
    username: { type: String, default: null },
    displayName: { type: String, default: null },
    profileImage: { type: String, default: null },
    eligible: { type: Boolean, required: true, default: true },
    totalXP: { ...nonNegInt, default: 0 },
    arenaXP: { ...nonNegInt, default: 0 },
    openingBalanceXP: { ...nonNegInt, default: 0 },
    distinctSolvedCount: { ...nonNegInt, default: 0 },
    activeBadgeCount: { ...nonNegInt, default: 0 },
    historicalSolveCount: { ...nonNegInt, default: 0 },
    historicalBadgeCount: { ...nonNegInt, default: 0 },
    erasedAt: { type: Date, default: null },
  },
  { collection: 'learner_profiles', timestamps: true, strict: 'throw' },
);
learnerProfileSchema.index({ userId: 1 }, { unique: true });
learnerProfileSchema.index({ eligible: 1, totalXP: -1, userId: 1 });

const challengeSolveSchema = new Schema(
  {
    userId: { type: String, required: true },
    challengeId: { type: Schema.Types.ObjectId, ref: 'DebugChallenge', required: true },
    challengeSlug: { type: String, required: true },
    firstSessionId: { type: Schema.Types.ObjectId, required: true },
    firstRevisionId: { type: Schema.Types.ObjectId, required: true },
    firstSolvedAt: { type: Date, required: true },
    solveCount: { ...nonNegInt, min: 1, default: 1 },
    bestXP: { ...nonNegInt, default: 0 },
    active: { type: Boolean, required: true, default: true },
  },
  { collection: 'challenge_solves', timestamps: true, strict: 'throw' },
);
challengeSolveSchema.index({ userId: 1, challengeId: 1 }, { unique: true });
challengeSolveSchema.index({ userId: 1, active: 1 });

const scoringInputsSchema = new Schema(
  {
    baseXP: { type: Number, default: null },
    remainingSeconds: { type: Number, default: null },
    remainingHearts: { type: Number, default: null },
    streakDays: { type: Number, default: null },
    policyVersion: { ...nonNegInt, min: 1, default: 1 },
  },
  { _id: false, strict: 'throw' },
);

const xpEventSchema = new Schema(
  {
    userId: { type: String, required: true },
    amount: safeInt,
    sourceType: { type: String, required: true, enum: XP_SOURCE_TYPES },
    producer: { type: String, required: true, enum: XP_PRODUCERS },
    sourceEventId: { type: String, required: true },
    payloadHash: { type: String, required: true },
    debugResultId: { type: String, default: null },
    challengeId: { type: Schema.Types.ObjectId, ref: 'DebugChallenge', default: null },
    challengeSlug: { type: String, default: null },
    revisionId: { type: Schema.Types.ObjectId, ref: 'ChallengeRevision', default: null },
    streakDays: { type: Number, default: null },
    scoringInputs: { type: scoringInputsSchema, required: true },
    compensatesEventId: { type: Schema.Types.ObjectId, ref: 'XPEvent', default: null },
    correctionReason: { type: String, default: null },
    awardedAt: { type: Date, required: true },
    anonymizedAt: { type: Date, default: null },
    compactedAt: { type: Date, default: null },
  },
  { collection: 'xp_events', timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' },
);
xpEventSchema.index({ producer: 1, sourceEventId: 1 }, { unique: true });
xpEventSchema.index({ userId: 1, awardedAt: -1 });
xpEventSchema.index({ awardedAt: 1, userId: 1 });
xpEventSchema.index(
  { userId: 1, streakDays: 1 },
  {
    unique: true,
    partialFilterExpression: { sourceType: 'dojo_streak_bonus', streakDays: { $type: 'number' } },
  },
);

const badgeEvidenceSchema = new Schema(
  {
    challengeId: { type: Schema.Types.ObjectId, required: true },
    challengeSlug: { type: String, required: true },
    sessionId: { type: Schema.Types.ObjectId, required: true },
  },
  { _id: false, strict: 'throw' },
);

const badgeGrantSchema = new Schema(
  {
    userId: { type: String, required: true },
    badgeKey: { type: String, required: true, enum: BADGE_CATALOG.map(b => b.key) },
    badgeName: { type: String, required: true },
    threshold: { ...nonNegInt, min: 1 },
    policyVersion: { ...nonNegInt, min: 1, default: 1 },
    evidence: { type: [badgeEvidenceSchema], required: true, default: [] },
    status: { type: String, required: true, enum: ['active', 'revoked'], default: 'active' },
    grantedAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revocationReason: { type: String, default: null },
  },
  { collection: 'badge_grants', timestamps: true, strict: 'throw' },
);
badgeGrantSchema.index({ userId: 1, badgeKey: 1 }, { unique: true });
badgeGrantSchema.index({ userId: 1, status: 1 });

const outboxEventSchema = new Schema(
  {
    eventType: { type: String, required: true, enum: ['xp.recorded', 'badges.updated', 'learner.erased'] },
    userId: { type: String, required: true },
    xpEventId: { type: Schema.Types.ObjectId, ref: 'XPEvent', default: null },
    payload: { type: Schema.Types.Mixed, required: true },
    status: { type: String, required: true, enum: ['pending', 'delivered'], default: 'pending' },
    attempts: { ...nonNegInt, default: 0 },
    lastError: { type: String, default: null },
    deliveredAt: { type: Date, default: null },
  },
  { collection: 'outbox_events', timestamps: true, strict: 'throw' },
);
outboxEventSchema.index({ status: 1, createdAt: 1 });

const erasureTombstoneSchema = new Schema(
  {
    userIdHash: { type: String, required: true },
    erasedAt: { type: Date, required: true },
    reason: { type: String, default: 'user_erasure_request' },
  },
  { collection: 'erasure_tombstones', timestamps: true, strict: 'throw' },
);
erasureTombstoneSchema.index({ userIdHash: 1 }, { unique: true });

export function progressionModels(connection: Connection) {
  function model<S extends Schema>(name: string, schema: S): Model<InferSchemaType<S>> {
    return (connection.models[name] as Model<InferSchemaType<S>> | undefined)
      ?? connection.model<InferSchemaType<S>>(name, schema);
  }
  return {
    LearnerProfile: model('LearnerProfile', learnerProfileSchema),
    ChallengeSolve: model('ChallengeSolve', challengeSolveSchema),
    XPEvent: model('XPEvent', xpEventSchema),
    BadgeGrant: model('BadgeGrant', badgeGrantSchema),
    OutboxEvent: model('OutboxEvent', outboxEventSchema),
    ErasureTombstone: model('ErasureTombstone', erasureTombstoneSchema),
  };
}
