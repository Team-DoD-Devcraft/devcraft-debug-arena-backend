import { once } from 'node:events';
import { createServer } from 'node:http';

export async function listen(t, app) {
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { server, base: 'http://127.0.0.1:' + server.address().port };
}
