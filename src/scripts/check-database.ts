import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { loadConfig } from '../config/env.js';

async function checkDatabase(): Promise<void> {
  const { mongoUri } = loadConfig();
  try {
    const name = await connectDatabase(mongoUri);
    console.log(`MongoDB ping succeeded. Selected database: ${name}`);
  } finally {
    await disconnectDatabase();
  }
}

checkDatabase().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Database verification failed.');
  process.exitCode = 1;
});
