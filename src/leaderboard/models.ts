import { Schema, type Connection, type InferSchemaType, type Model } from 'mongoose';

export const TIER_NAMES = ['top_10', 'top_25', 'participant', 'none'] as const;
export type TierName = (typeof TIER_NAMES)[number];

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

export function leaderboardModels(connection: Connection) {
  function model<S extends Schema>(name: string, schema: S): Model<InferSchemaType<S>> {
    return (connection.models[name] as Model<InferSchemaType<S>> | undefined)
      ?? connection.model<InferSchemaType<S>>(name, schema);
  }
  return {
    WeeklySnapshot: model('WeeklySnapshot', weeklySnapshotSchema),
  };
}
