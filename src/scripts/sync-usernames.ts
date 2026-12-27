import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { progressionModels } from '../progression/models.js';

function parseArg(prefix: string): string | undefined {
  return process.argv.find(a => a.startsWith(prefix))?.slice(prefix.length);
}

async function run() {
  const apply = process.argv.includes('--apply');
  const rebuildLeaderboard = process.argv.includes('--rebuild-leaderboard');
  const arenaEnvFile = parseArg('--arena-env-file=') ?? '.env';
  const authEnvFile = parseArg('--auth-env-file=') ?? '../devcraft-auth-backend/.env.cloud-development.local';
  const arenaUrl = (parseArg('--arena-url=') ?? 'http://localhost:5003').replace(/\/+$/, '');
  const token = parseArg('--token=') ?? process.env.ARENA_SYNC_TOKEN;

  const authEnv = dotenv.config({ path: authEnvFile, processEnv: {}, override: true, quiet: true });
  if (authEnv.error || !authEnv.parsed?.MONGODB_URI?.trim()) {
    throw new Error(`Missing MONGODB_URI in auth env file: ${authEnvFile}`);
  }
  const authUri = authEnv.parsed.MONGODB_URI.trim();

  const arenaEnv = dotenv.config({ path: arenaEnvFile, processEnv: {}, override: true, quiet: true });
  if (arenaEnv.error || !arenaEnv.parsed?.MONGO_URI?.trim()) {
    throw new Error(`Missing MONGO_URI in arena env file: ${arenaEnvFile}`);
  }
  const arenaUri = arenaEnv.parsed.MONGO_URI.trim();

  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);

  const authConn = await mongoose
    .createConnection(authUri, {
      dbName: 'devcraft_auth',
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    })
    .asPromise();

  let authUsers: Array<{ userId: string; username: string }>;
  try {
    const docs = await authConn
      .collection('accounts')
      .find({ username: { $type: 'string', $ne: '' } }, { projection: { _id: 1, username: 1 } })
      .toArray();
    authUsers = docs
      .map(d => ({
        userId: String(d._id),
        username: typeof d.username === 'string' ? d.username.trim().toLowerCase() : '',
      }))
      .filter(u => u.username.length > 0);
  } finally {
    await authConn.close();
  }

  const arenaDbName = await connectDatabase(arenaUri, { autoIndex: false, autoCreate: false });
  let toSync: Array<{ userId: string; username: string }>;
  let arenaProfilesScanned: number;
  try {
    const { LearnerProfile } = progressionModels(mongoose.connection);
    const profiles = await LearnerProfile.find().select({ userId: 1, username: 1 }).lean();
    arenaProfilesScanned = profiles.length;
    const currentMap = new Map(profiles.map(p => [p.userId, p.username ?? null]));
    toSync = authUsers.filter(u => currentMap.has(u.userId) && currentMap.get(u.userId) !== u.username);
  } finally {
    await disconnectDatabase();
  }

  if (!apply) {
    console.log(
      JSON.stringify({
        dryRun: true,
        authDatabase: 'devcraft_auth',
        arenaDatabase: arenaDbName,
        authAccountsWithUsername: authUsers.length,
        arenaProfilesScanned,
        toSyncCount: toSync.length,
      }),
    );
    return;
  }

  if (!token) {
    throw new Error('Missing --token=<curator-or-roster-jwt> or ARENA_SYNC_TOKEN for --apply');
  }

  let synced = 0;
  for (let i = 0; i < toSync.length; i += 500) {
    const batch = toSync.slice(i, i + 500);
    const res = await fetch(`${arenaUrl}/api/v1/internal/roster/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ users: batch }),
    });
    if (!res.ok) {
      throw new Error(`Roster batch sync failed (HTTP ${res.status})`);
    }
    const payload = (await res.json()) as { synced?: number };
    synced += payload.synced ?? batch.length;
  }

  let rebuilt = false;
  if (rebuildLeaderboard) {
    const res = await fetch(`${arenaUrl}/api/v1/internal/leaderboards/rebuild`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ force: true }),
    });
    if (!res.ok) {
      throw new Error(`Leaderboard rebuild failed (HTTP ${res.status})`);
    }
    rebuilt = true;
  }

  console.log(
    JSON.stringify({
      dryRun: false,
      authDatabase: 'devcraft_auth',
      arenaDatabase: arenaDbName,
      synced,
      rebuilt,
    }),
  );
}

const isCli =
  process.argv[1]?.endsWith('sync-usernames.ts') ||
  process.argv[1]?.endsWith('sync-usernames.js');
if (isCli) {
  await run();
}
