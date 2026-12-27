import mongoose from 'mongoose';

const databaseName = 'devcraft_debug_arena';
const connection = mongoose.connection;

// Event payloads and driver messages can contain connection details.
connection.on('error', () => console.error('MongoDB connection error.'));
connection.on('disconnected', () => console.info('MongoDB disconnected.'));
connection.on('reconnected', () => console.info('MongoDB reconnected.'));

function connectionFailure(error: unknown): Error {
  if ((error instanceof Error && error.name === 'MongoParseError') || error instanceof URIError
      || error instanceof mongoose.mongo.MongoInvalidArgumentError) {
    return new Error('Invalid MongoDB connection configuration. Check the URI format and options.');
  }
  if (error instanceof Error && (('code' in error && error.code === 18)
      || /auth(?:entication)? failed/i.test(error.message))) {
    return new Error('MongoDB authentication failed. Check the database user, password, and authentication source.');
  }
  if (error instanceof mongoose.mongo.MongoOperationTimeoutError
      || error instanceof mongoose.mongo.MongoNetworkTimeoutError
      || (error instanceof Error && /timed? ?out/i.test(error.message))) {
    return new Error('MongoDB timed out. Check cluster availability, connectivity, and the Atlas IP access list.');
  }
  return new Error('Could not reach MongoDB. Check cluster availability, DNS, network access, TLS, and the Atlas IP access list.');
}

export async function connectDatabase(
  uri: string,
  options?: { autoIndex?: boolean; autoCreate?: boolean },
): Promise<string> {
  try {
    await mongoose.connect(uri, {
      dbName: databaseName,
      autoIndex: options?.autoIndex ?? true,
      autoCreate: options?.autoCreate ?? true,
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });
  } catch (error) {
    throw connectionFailure(error);
  }
  return verifyDatabase();
}

export async function verifyDatabase(): Promise<string> {
  const db = connection.db;
  if (connection.readyState !== mongoose.STATES.connected || !db) {
    throw new Error('MongoDB is unavailable.');
  }
  if (db.databaseName !== databaseName) {
    throw new Error('MongoDB selected an unexpected database.');
  }
  try {
    await db.command({ ping: 1 }, { timeoutMS: 3000 });
  } catch (error) {
    throw connectionFailure(error);
  }
  return db.databaseName;
}

export async function disconnectDatabase(): Promise<void> {
  try {
    await mongoose.disconnect();
  } catch {
    throw new Error('MongoDB disconnection failed.');
  }
}
