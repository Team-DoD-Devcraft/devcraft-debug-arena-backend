import mongoose, { type Connection } from 'mongoose';
import { pathToFileURL } from 'node:url';
import { ChallengeCatalog } from './catalog.js';
import { challengeModels } from './models.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { evaluatorRuntimeDigest, evaluatorWorkerSecret, evaluatorWorkerUrl } from '../config/env.js';
import { trustedDraftProvider } from '../evaluator/certification-provider.js';
import { WorkerEvaluator } from '../evaluator/worker-client.js';

export const oldRuntime = 'sha256:bbaaa122bfefaa6522a870a1f3a90e6e970e89efe489acb974bac870387c7118';
export const newRuntime = 'sha256:74b8c59794959d28fb4eb08f49aa1e187f85ee8d591ce287e4fa20a2c56b62b5';

export async function recertifyPublished(db: Connection, catalog: ChallengeCatalog, apply: boolean,
  report: (message: string) => void) {
  if (db.db?.databaseName !== 'devcraft_debug_arena') throw Error('Unexpected database');
  const { Challenge, Revision } = challengeModels(db);
  const oldIds = await Revision.distinct('_id', { 'content.runtimeDigest': oldRuntime, publishedAt: { $ne: null } });
  const pinned = await db.collection('debug_sessions').aggregate([
    { $match: { revisionId: { $in: oldIds }, status: { $in: ['active', 'pending_evaluation'] } } },
    { $group: { _id: { revision: '$revisionId', status: '$status' }, count: { $sum: 1 } } },
  ]).toArray();
  report('Old-runtime active/pending session counts: ' + JSON.stringify(pinned));
  const current = await Challenge.find({ currentPublishedRevision: { $ne: null } }).sort({ displayOrder: 1, slug: 1 }).lean();
  const pending = [];
  for (const item of current) {
    const rev = await Revision.findOne({ _id: item.currentPublishedRevision, challenge: item._id,
      publishedAt: { $ne: null } }, 'content.runtimeDigest certification.runtimeDigest certification.revisionId').lean();
    const runtime = rev?.content?.runtimeDigest;
    if (!rev || rev.certification?.runtimeDigest !== runtime || rev.certification?.revisionId !== String(rev._id)) {
      throw Error('Published revision has inconsistent certification');
    }
    if (runtime !== oldRuntime && runtime !== newRuntime) throw Error('Unexpected published revision or runtime');
    report([item.slug, String(rev._id), 'catalogVersion=' + item.catalogVersion,
      runtime === newRuntime ? 'already current' : 'requires certification'].join(' '));
    if (runtime === oldRuntime) pending.push(item);
  }
  if (apply) for (const item of pending) {
    report('Certifying ' + item.slug);
    const result = await catalog.recertify(item.slug, String(item.currentPublishedRevision), item.catalogVersion, oldRuntime, newRuntime);
    report('Published ' + item.slug + ' ' + result.id + ' catalogVersion=' + result.catalogVersion);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === '--apply')) throw Error('Invalid arguments');
  const apply = args.length === 1;
  if (evaluatorRuntimeDigest(process.env) !== newRuntime) throw Error('Incorrect deployed runtime');
  let evaluator;
  if (apply) {
    const endpoint = evaluatorWorkerUrl(process.env);
    if (endpoint.protocol !== 'https:' || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error('Verified HTTPS required');
    evaluator = new WorkerEvaluator({ endpoint, secret: evaluatorWorkerSecret(process.env), runtimeDigest: newRuntime });
  }
  try {
    await connectDatabase(process.env.MONGO_URI ?? '', { autoIndex: false, autoCreate: false });
    const catalog = new ChallengeCatalog(mongoose.connection, evaluator && trustedDraftProvider(evaluator, newRuntime));
    await recertifyPublished(mongoose.connection, catalog, apply, console.log);
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Recertification stopped. Check arguments, runtime, database, worker configuration and catalog versions. Rerun dry-run before retry.');
    process.exitCode = 1;
  });
}
