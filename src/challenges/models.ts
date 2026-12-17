import { Schema, type Connection, type InferSchemaType, type Model } from 'mongoose';
import { ChallengeError, durations, isDigest, parseContent, parseDraftContent, parseSuite, slugValue } from './validation.js';
import { suiteDigest } from './certification.js';

const text = { type: String, required: true } as const;
const number = { type: Number, required: true, min: 0, validate: Number.isSafeInteger } as const;
const sha = { ...text, validate: isDigest };
const nested = { _id: false, strict: 'throw' } as const;
const strings = { type: [String], default: undefined, required: true } as const;
const challengeSchema = new Schema({
  slug: { ...text, immutable: true, validate: (value: string) => slugValue(value) === value },
  displayOrder: number, currentPublishedRevision: { type: Schema.Types.ObjectId, ref: 'ChallengeRevision', default: null },
  lastRevision: { ...number, default: 1 }, catalogVersion: { ...number, default: 0 },
  catalogCurator: text,
}, { collection: 'debug_challenges', timestamps: true, strict: 'throw' });
challengeSchema.index({ slug: 1 }, { unique: true });
challengeSchema.index({ displayOrder: 1, slug: 1 });

const fileSchema = new Schema({ path: text, content: { type: String, default: '' } }, nested);
const contentSchema = new Schema({
  title: text, technology: text, difficulty: { ...text, enum: Object.keys(durations) }, description: text, prompt: text,
  expectedBehavior: strings, starterFiles: { type: [fileSchema], required: true, default: undefined },
  editablePaths: strings, terminalLogs: strings, browserLogs: strings, baseXP: number,
  timeLimitSeconds: number, runtimeDigest: { type: String, validate: isDigest },
  guidance: { type: new Schema({ shortProblem: text, bugLine: text, practise: strings, hint: text,
    checkMessage: text, insight: text, tip: text }, nested), default: undefined },
}, nested);
const evidenceSchema = new Schema({
  revisionId: text, draftVersion: number, starterDigest: sha, suiteDigest: sha,
  referenceFixDigest: sha, runtimeDigest: sha, evidenceId: text,
  starterFailedIntendedTest: { type: Boolean, required: true, validate: (ok: boolean) => ok },
  referencePassedAll: { type: Boolean, required: true, validate: (ok: boolean) => ok },
}, nested);
const revisionSchema = new Schema({
  challenge: { type: Schema.Types.ObjectId, ref: 'DebugChallenge', required: true, immutable: true },
  revisionNumber: { ...number, min: 1, immutable: true }, draftVersion: { ...number, default: 1 },
  content: { type: contentSchema, required: true }, curator: text, publishedAt: { type: Date, default: null },
  certification: { type: evidenceSchema, default: null },
}, { collection: 'debug_challenge_revisions', timestamps: true, strict: 'throw', optimisticConcurrency: true });
revisionSchema.index({ challenge: 1, revisionNumber: 1 }, { unique: true });
revisionSchema.pre('validate', function () {
  const localDraft = this.isNew && this.$locals.localMaintainerDraft === true && !this.certification && !this.publishedAt;
  const validateContent = localDraft ? parseDraftContent : parseContent;
  validateContent(this.toObject().content);
  if (this.publishedAt && !this.certification) this.invalidate('certification', 'Evidence required');
});

const caseSchema = new Schema({ testId: text, description: text, testScript: text }, nested);
const suiteSchema = new Schema({
  revision: { type: Schema.Types.ObjectId, ref: 'ChallengeRevision', required: true, immutable: true },
  cases: { type: [caseSchema], required: true, default: undefined }, referenceFixDigest: sha,
  suiteDigest: sha, curator: text, sealed: { type: Boolean, default: false },
}, { collection: 'debug_challenge_test_suites', timestamps: true, strict: 'throw', optimisticConcurrency: true });
suiteSchema.index({ revision: 1 }, { unique: true });
suiteSchema.pre('validate', function () {
  const { cases, referenceFixDigest } = this.toObject();
  const suite = parseSuite({ cases, referenceFixDigest });
  if (suiteDigest(suite) !== this.suiteDigest) this.invalidate('suiteDigest', 'Suite digest mismatch');
});

// All authoring writes use versioned document saves in a transaction. Query updates
// bypass document validation, so exclude them from the revision and private suite models.
function protectHistory(schema: Schema, lockField: string) {
  function remember(doc: { get(key: string): unknown; isSelected(key: string): boolean; $locals: Record<string, unknown> }) {
    doc.$locals.historyLocked = !doc.isSelected(lockField) || Boolean(doc.get(lockField));
  }
  schema.post('init', remember);
  schema.post('save', remember);
  schema.pre('save', function () {
    if (this.$locals.historyLocked) throw new ChallengeError(409, 'Published content is immutable');
  });
  function requireDocumentSave(): never {
    throw new ChallengeError(409, 'Use versioned challenge authoring');
  }
  schema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
    'deleteOne', 'deleteMany', 'findOneAndDelete'], requireDocumentSave);
  schema.pre('bulkWrite', requireDocumentSave);
  schema.pre('insertMany', requireDocumentSave);
  schema.pre('deleteOne', { document: true, query: false }, requireDocumentSave);
}
revisionSchema.plugin(protectHistory, 'publishedAt');
suiteSchema.plugin(protectHistory, 'sealed');

export function challengeModels(connection: Connection) {
  function model<S extends Schema>(name: string, schema: S): Model<InferSchemaType<S>> {
    return connection.models[name] as Model<InferSchemaType<S>> | undefined
      ?? connection.model<InferSchemaType<S>>(name, schema);
  }
  return { Challenge: model('DebugChallenge', challengeSchema), Revision: model('ChallengeRevision', revisionSchema),
    TestSuite: model('ChallengeTestSuite', suiteSchema) };
}
