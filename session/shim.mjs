import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { connectCodex } from '../adapters/codex/index.mjs';

export async function listenShim(path, args, options, command = 'codex') {
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ server, path: '/rpc' });
  const connections = new Set();
  sockets.on('connection', socket => {
    const exited = connectCodex(socket, command, args, options).catch(error => {
      console.error('Codex connection cleanup failed: ' + error.message);
    });
    connections.add(exited);
    exited.then(() => connections.delete(exited));
  });
  server.listen(path);
  await once(server, 'listening');
  return async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise(resolve => server.close(resolve));
    await Promise.all(connections);
  };
}
