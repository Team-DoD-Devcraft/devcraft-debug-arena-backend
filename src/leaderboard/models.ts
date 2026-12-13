import { Schema, type Connection, type InferSchemaType, type Model } from 'mongoose';

export const TIER_NAMES = ['top_10', 'top_25', 'participant', 'none'] as const;
export type TierName = (typeof TIER_NAMES)[number];
export const DAILY_LEADERBOARD_LOCK = 'daily_leaderboard_publish';

const nonNegInt = { type: Number, required: true, min: 0, validate: Number.isSafeInteger } as const;

const snapshotEntrySchema = new Schema(
  {
    userId: { type: String, required: true },
    displayName: { type: String, default: null },
    xp: nonNegInt,
    rank: { ...nonNegInt, min: 1 },
    tier: { type: String, required: true, enum: TIER_NAMES },
  },
  { _id: false, strict: 'throw' },
);

const weeklySnapshotSchema = new Schema(
  {
    weekKey: { type: String, required: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    version: { ...nonNegInt, min: 1 },
    status: { type: String, required: true, enum: ['provisional', 'finalized', 'superseded'], default: 'finalized' },
    policyVersion: { ...nonNegInt, min: 1, default: 1 },
    eligiblePopulation: nonNegInt,
    top10Seats: nonNegInt,
    top25Seats: nonNegInt,
    entries: { type: [snapshotEntrySchema], required: true, default: [] },
    frozenAt: { type: Date, required: true },
    supersedesSnapshotId: { type: Schema.Types.ObjectId, ref: 'WeeklySnapshot', default: null },
  },
  { collection: 'weekly_snapshots', timestamps: true, strict: 'throw' },
);
weeklySnapshotSchema.index({ weekKey: 1, version: 1 }, { unique: true });
weeklySnapshotSchema.index({ weekKey: 1, status: 1 });
weeklySnapshotSchema.index({ 'entries.userId': 1 });

const leaderboardPublicationSchema = new Schema(
  {
    publicationId: { type: String, required: true },
    generation: { ...nonNegInt, min: 1 },
    scheduleKey: { type: String, required: true },
    timeZone: { type: String, required: true, default: 'Asia/Colombo' },
    cutoffAt: { type: Date, required: true },
    publishedAt: { type: Date, default: null },
    nextScheduledAt: { type: Date, required: true },
    eligiblePopulation: nonNegInt,
    status: { type: String, required: true, enum: ['building', 'published', 'failed'], default: 'building' },
    errorMessage: { type: String, default: null },
  },
  { collection: 'leaderboard_publications', timestamps: true, strict: 'throw' },
);
leaderboardPublicationSchema.index({ publicationId: 1 }, { unique: true });
leaderboardPublicationSchema.index({ status: 1, generation: -1 });
leaderboardPublicationSchema.index({ status: 1, cutoffAt: -1 });
leaderboardPublicationSchema.index(
  { scheduleKey: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['building', 'published'] } } },
);

const leaderboardSnapshotEntrySchema = new Schema(
  {
    publicationId: { type: String, required: true },
    period: { type: String, required: true, enum: ['global', 'daily', 'weekly', 'monthly', 'badges'] },
    periodKey: { type: String, required: true },
    userId: { type: String, required: true },
    displayName: { type: String, required: true },
    score: nonNegInt,
    xp: nonNegInt,
    rank: { ...nonNegInt, min: 1 },
    badges: { type: Number, min: 0, default: undefined },
  },
  { collection: 'leaderboard_snapshot_entries', strict: 'throw' },
);
leaderboardSnapshotEntrySchema.index({ publicationId: 1, period: 1, rank: 1, userId: 1 });
leaderboardSnapshotEntrySchema.index({ publicationId: 1, period: 1, userId: 1 }, { unique: true });

leaderboardSnapshotEntrySchema.index({ userId: 1 });

const schedulerLockSchema = new Schema(
  {
    lockKey: { type: String, required: true },
    ownerId: { type: String, required: true },
    lockedUntil: { type: Date, required: true },
    lastSuccessAt: { type: Date, default: null },
    lastScheduleKey: { type: String, default: null },
    privacyRevision: { type: Number, default: 0 },
  },
  { collection: 'scheduler_locks', timestamps: true, strict: 'throw' },
);
schedulerLockSchema.index({ lockKey: 1 }, { unique: true });

export function leaderboardModels(connection: Connection) {
  function model<S extends Schema>(name: string, schema: S): Model<InferSchemaType<S>> {
    return (connection.models[name] as Model<InferSchemaType<S>> | undefined)
      ?? connection.model<InferSchemaType<S>>(name, schema);
  }
  return {
    WeeklySnapshot: model('WeeklySnapshot', weeklySnapshotSchema),
    LeaderboardPublication: model('LeaderboardPublication', leaderboardPublicationSchema),
    LeaderboardSnapshotEntry: model('LeaderboardSnapshotEntry', leaderboardSnapshotEntrySchema),
    SchedulerLock: model('SchedulerLock', schedulerLockSchema),
  };
}
