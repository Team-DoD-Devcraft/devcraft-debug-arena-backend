import { type ClientSession, type Connection, type PipelineStage } from 'mongoose';
import { binding, suiteDigest, type CertificationProvider } from './certification.js';
import { challengeModels } from './models.js';
import { ChallengeError, contentKeys, durations, integer, parseContent, parseDraftContent, parseSuite, record, slugValue } from './validation.js';

function missing(): never { throw new ChallengeError(404, 'Challenge resource unavailable'); }
function conflict(): never { throw new ChallengeError(409, 'Revision or catalog version conflict'); }

export function objectId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) throw new ChallengeError(400, 'Invalid revision ID');
  return value;
}

function cursorValue(raw: unknown, difficulty: unknown, technology: unknown): { order: number; slug: string } {
  try {
    if (typeof raw !== 'string' || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw Error();
    const data = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(data) || data.length !== 4 || data[2] !== (difficulty ?? null)
        || data[3] !== (technology ?? null)) throw Error();
    return { order: integer(data[0], 'cursor order'), slug: slugValue(data[1]) };
  } catch { throw new ChallengeError(400, 'Invalid cursor for these filters'); }
}

export class ChallengeCatalog {
  private readonly models;
  constructor(private readonly db: Connection, private readonly certify?: CertificationProvider) {
    this.models = challengeModels(db);
  }

  async initialize(): Promise<void> {
    try {
      await Promise.all(Object.values(this.models).map(model => model.init()));
    } catch {
      throw new Error('Challenge storage initialization failed. Check collection and index permissions.');
    }
  }

  private async revision(id: string, session: ClientSession | null = null) {
    const revision = await this.models.Revision.findById(objectId(id)).session(session);
    return revision ?? missing();
  }

  private async draft(id: string, version: number, session: ClientSession) {
    const revision = await this.revision(id, session);
    if (revision.publishedAt || revision.draftVersion !== version) conflict();
    return revision;
  }

  async getRevision(id: string) {
    const revision = await this.revision(id);
    const challenge = await this.models.Challenge.findById(revision.challenge).lean();
    if (!challenge) missing();
    return { id: revision.id, slug: challenge.slug, revisionNumber: revision.revisionNumber,
      draftVersion: revision.draftVersion, catalogVersion: challenge.catalogVersion, publishedAt: revision.publishedAt,
      isCurrent: challenge.currentPublishedRevision?.equals(revision._id) ?? false,
      content: revision.toObject().content, curator: revision.curator };
  }

  async create(raw: unknown, curator: string, privateSuite?: unknown) {
    return this.insert(raw, curator, privateSuite, false);
  }

  async createLocalDraft(raw: unknown, privateSuite: unknown) {
    return this.insert(raw, 'local-maintainer-seed', privateSuite, true);
  }

  private async insert(raw: unknown, curator: string, privateSuite: unknown, localDraft: boolean) {
    const body = record(raw, ['slug', 'displayOrder', 'content']);
    const slug = slugValue(body.slug);
    const displayOrder = integer(body.displayOrder === undefined ? 0 : body.displayOrder, 'displayOrder');
    const content = localDraft ? parseDraftContent(body.content) : parseContent(body.content);
    const suite = privateSuite === undefined ? undefined : parseSuite(privateSuite);
    return this.db.transaction(async session => {
      const challenge = new this.models.Challenge({ slug, displayOrder, catalogCurator: curator });
      await challenge.save({ session });
      const revision = new this.models.Revision({ challenge: challenge._id, revisionNumber: 1, content, curator });
      revision.$locals.localMaintainerDraft = localDraft;
      await revision.save({ session });
      if (suite) {
        await new this.models.TestSuite({ revision: revision._id, ...suite, suiteDigest: suiteDigest(suite), curator })
          .save({ session });
      }
      return { slug, id: revision.id, revisionNumber: 1, draftVersion: 1, catalogVersion: 0 };
    });
  }

  private inTransaction<T>(session: ClientSession | undefined, work: (tx: ClientSession) => Promise<T>) {
    return session ? work(session) : this.db.transaction(work);
  }

  async recertify(slug: string, sourceId: string, catalogVersion: number, oldRuntime: string, newRuntime: string) {
    const curator = 'runtime-recertification';
    return this.db.getClient().withSession(session => session.withTransaction(async () => {
      const source = await this.revision(sourceId, session);
      if (!source.publishedAt || source.content.runtimeDigest !== oldRuntime) conflict();
      const current = await this.models.Challenge.exists({ _id: source.challenge, slug,
        currentPublishedRevision: source._id, catalogVersion }).session(session);
      if (!current) conflict();
      const draft = await this.clone(slug, { sourceRevisionId: sourceId }, curator, session);
      const edited = await this.edit(draft.id, { draftVersion: draft.draftVersion,
        content: { runtimeDigest: newRuntime } }, curator, session);
      return this.publish(draft.id, { draftVersion: edited.draftVersion, catalogVersion }, curator, session);
    }, { readPreference: 'primary', readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
  }

  async clone(slug: string, raw: unknown, curator: string, sessionOverride?: ClientSession) {
    const body = record(raw, ['sourceRevisionId']);
    const id = objectId(body.sourceRevisionId);
    return this.inTransaction(sessionOverride, async session => {
      const source = await this.revision(id, session);
      const challenge = await this.models.Challenge.findOneAndUpdate({ slug: slugValue(slug), _id: source.challenge },
        { $inc: { lastRevision: 1 } }, { returnDocument: 'after', session });
      if (!challenge) missing();
      const revision = new this.models.Revision({ challenge: source.challenge, revisionNumber: challenge.lastRevision,
        content: source.toObject().content, curator });
      await revision.save({ session });
      const suite = await this.models.TestSuite.findOne({ revision: source._id }).session(session).lean();
      if (suite) await new this.models.TestSuite({ revision: revision._id, cases: suite.cases,
        referenceFixDigest: suite.referenceFixDigest, suiteDigest: suite.suiteDigest, curator }).save({ session });
      return { id: revision.id, slug, revisionNumber: revision.revisionNumber, draftVersion: 1,
        catalogVersion: challenge.catalogVersion };
    });
  }

  async edit(id: string, raw: unknown, curator: string, sessionOverride?: ClientSession) {
    const body = record(raw, ['draftVersion', 'content']);
    const version = integer(body.draftVersion, 'draftVersion');
    const changes = record(body.content, contentKeys);
    if (!Object.keys(changes).length) throw new ChallengeError(400, 'Supply at least one content field');
    return this.inTransaction(sessionOverride, async session => {
      const revision = await this.draft(id, version, session);
      revision.set('content', parseContent({ ...revision.toObject().content, ...changes }));
      revision.set({ curator, certification: null, draftVersion: version + 1 });
      await revision.save({ session });
      return { id, draftVersion: revision.draftVersion };
    });
  }

  async tests(id: string) {
    const revision = await this.revision(id);
    const suite = await this.models.TestSuite.findOne({ revision: revision._id }).lean();
    if (!suite) missing();
    return { revisionId: id, draftVersion: revision.draftVersion, cases: suite.cases,
      referenceFixDigest: suite.referenceFixDigest, suiteDigest: suite.suiteDigest };
  }

  async replaceTests(id: string, raw: unknown, curator: string) {
    const body = record(raw, ['draftVersion', 'cases', 'referenceFixDigest']);
    const version = integer(body.draftVersion, 'draftVersion');
    const parsed = parseSuite({ cases: body.cases, referenceFixDigest: body.referenceFixDigest });
    return this.db.transaction(async session => {
      const revision = await this.draft(id, version, session);
      const suite = await this.models.TestSuite.findOne({ revision: revision._id }).session(session)
        ?? new this.models.TestSuite({ revision: revision._id });
      suite.set({ ...parsed, suiteDigest: suiteDigest(parsed), curator });
      await suite.save({ session });
      revision.set({ curator, certification: null, draftVersion: version + 1 });
      await revision.save({ session });
      return { revisionId: id, draftVersion: revision.draftVersion, suiteDigest: suite.suiteDigest };
    });
  }

  async publish(id: string, raw: unknown, curator: string, sessionOverride?: ClientSession) {
    const body = record(raw, ['draftVersion', 'catalogVersion']);
    const version = integer(body.draftVersion, 'draftVersion');
    const catalogVersion = integer(body.catalogVersion, 'catalogVersion');
    return this.inTransaction(sessionOverride, async session => {
      const revision = await this.draft(id, version, session);
      const suite = await this.models.TestSuite.findOne({ revision: revision._id }).session(session);
      if (!suite) throw new ChallengeError(422, 'A hidden behavioral suite is required');
      const content = parseContent(revision.toObject().content);
      const { cases, referenceFixDigest } = suite.toObject();
      if (!content.terminalLogs.length && !content.browserLogs.length) {
        throw new ChallengeError(422, 'At least one initial scenario log is required for publication');
      }
      const expected = binding(revision.id, version, content, parseSuite({ cases, referenceFixDigest }));
      if (!this.certify) throw new ChallengeError(503, 'Trusted certification unavailable');
      const evidence = await this.certify(Object.freeze(expected)).catch(() => {
        throw new ChallengeError(503, 'Trusted certification unavailable');
      });
      if (!evidence || typeof evidence.evidenceId !== 'string' || !evidence.evidenceId.trim()
          || evidence.starterFailedIntendedTest !== true || evidence.referencePassedAll !== true
          || Object.entries(expected).some(([key, value]) => evidence[key as keyof typeof expected] !== value)) {
        throw new ChallengeError(409, 'Trusted certification does not match this draft');
      }
      const change = await this.models.Challenge.updateOne({ _id: revision.challenge, catalogVersion },
        { $set: { currentPublishedRevision: revision._id, catalogCurator: curator }, $inc: { catalogVersion: 1 } }, { session });
      if (!change.modifiedCount) conflict();
      revision.set({ publishedAt: new Date(), certification: evidence, curator });
      await revision.save({ session });
      suite.sealed = true;
      await suite.save({ session });
      return { id, catalogVersion: catalogVersion + 1, publishedAt: revision.publishedAt };
    });
  }

  async retire(id: string, raw: unknown, curator: string) {
    const body = record(raw, ['catalogVersion']);
    const catalogVersion = integer(body.catalogVersion, 'catalogVersion');
    const revision = await this.revision(id);
    const result = await this.models.Challenge.updateOne({ _id: revision.challenge,
      currentPublishedRevision: revision._id, catalogVersion },
    { $set: { currentPublishedRevision: null, catalogCurator: curator }, $inc: { catalogVersion: 1 } });
    if (!result.modifiedCount) conflict();
    return { id, catalogVersion: catalogVersion + 1, retired: true };
  }

  private published(match: Record<string, unknown>, detail: boolean): PipelineStage[] {
    // Positive projections only. The private suite collection never participates in learner reads.
    const projection: Record<string, unknown> = { _id: 0, slug: 1, displayOrder: 1, revisionId: '$rev._id',
      revisionNumber: '$rev.revisionNumber' };
    const fields = ['title', 'technology', 'difficulty', 'description', 'timeLimitSeconds', 'baseXP'];
    if (detail) fields.push('prompt', 'expectedBehavior', 'starterFiles', 'editablePaths',
      'terminalLogs', 'browserLogs', 'guidance');
    for (const key of fields) projection[key] = '$rev.content.' + key;
    return [
      { $match: { currentPublishedRevision: { $type: 'objectId' }, ...match } },
      { $sort: { displayOrder: 1, slug: 1 } },
      { $lookup: { from: this.models.Revision.collection.name, localField: 'currentPublishedRevision',
        foreignField: '_id', as: 'rev' } }, { $unwind: '$rev' },
      { $match: { 'rev.publishedAt': { $type: 'date' }, 'rev.content.runtimeDigest': { $regex: /^sha256:[0-9a-f]{64}$/ }, $expr: { $eq: ['$rev.challenge', '$_id'] } } },
      { $project: projection },
    ];
  }

  async detail(slug: string) {
    const [result] = await this.models.Challenge.aggregate(this.published({ slug: slugValue(slug) }, true));
    return result ?? missing();
  }

  async localDraftPreview() {
    const items = await this.models.Challenge.aggregate([
      { $match: { catalogCurator: 'local-maintainer-seed', currentPublishedRevision: null } },
      { $sort: { displayOrder: 1, slug: 1 } },
      { $lookup: { from: this.models.Revision.collection.name, localField: '_id', foreignField: 'challenge',
        as: 'revision', pipeline: [{ $sort: { revisionNumber: -1 } }, { $limit: 1 }] } },
      { $unwind: '$revision' },
      { $match: { 'revision.publishedAt': null, 'revision.certification': null } },
      { $project: { _id: 0, slug: 1, displayOrder: 1, revisionId: '$revision._id',
        revisionNumber: '$revision.revisionNumber', title: '$revision.content.title',
        technology: '$revision.content.technology', difficulty: '$revision.content.difficulty',
        description: '$revision.content.description', timeLimitSeconds: '$revision.content.timeLimitSeconds',
        baseXP: '$revision.content.baseXP', prompt: '$revision.content.prompt',
        expectedBehavior: '$revision.content.expectedBehavior', status: { $literal: 'draft' } } },
    ]);
    return { items };
  }

  async list(raw: unknown) {
    const { difficulty, tech, cursor, limit = '20' } = record(raw, ['difficulty', 'tech', 'cursor', 'limit']);
    if ((difficulty !== undefined && (typeof difficulty !== 'string' || !Object.hasOwn(durations, difficulty)))
        || (tech !== undefined && (typeof tech !== 'string' || !tech.trim() || Buffer.byteLength(tech) > 64))
        || typeof limit !== 'string' || !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)) {
      throw new ChallengeError(400, 'Invalid catalog filters or limit');
    }
    const match: Record<string, unknown> = {};
    if (cursor !== undefined) {
      const after = cursorValue(cursor, difficulty, tech);
      match.$or = [{ displayOrder: { $gt: after.order } }, { displayOrder: after.order, slug: { $gt: after.slug } }];
    }
    const pipeline = this.published(match, false);
    pipeline.push({ $match: { ...(difficulty && { difficulty }), ...(tech && { technology: tech }) } },
      { $limit: Number(limit) + 1 });
    const items = await this.models.Challenge.aggregate(pipeline);
    let nextCursor: string | null = null;
    if (items.length > Number(limit)) {
      items.pop();
      const last = items.at(-1)!;
      nextCursor = Buffer.from(JSON.stringify([last.displayOrder, last.slug, difficulty, tech])).toString('base64url');
    }
    return { items, nextCursor };
  }
}
