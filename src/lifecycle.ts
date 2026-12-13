import type { Server } from 'node:http';

export async function shutdown(
  server: Server,
  disconnectMongo: () => Promise<void>,
  closeRealtime?: () => Promise<void>,
): Promise<void> {
  const deadline = setTimeout(() => server.closeAllConnections(), 5000);
  try {
    if (closeRealtime) {
      await closeRealtime().catch(() => {});
    }
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
  } finally {
    clearTimeout(deadline);
    await disconnectMongo();
  }
}
