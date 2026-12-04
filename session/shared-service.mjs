import { once } from 'node:events';
import { chmod, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws';

import { sharedGeminiRuntime } from './control.mjs';
import { routeCodex } from '../adapters/codex/index.mjs';

export async function listenSharedService(path, nativePath, options = {}) {
  const directory = await stat(dirname(path));
  if (directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw new Error('The public socket needs a private directory owned by the current user.');
  }
  const server = createServer((_request, response) => response.writeHead(404).end());
  const shared = sharedGeminiRuntime(nativePath);
  const serviceOptions = { ...options, shared };
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', client => {
    client.pause();
    const upstream = new WebSocket('ws+unix://' + nativePath + ':/');
    client.on('error', () => client.terminate());
    upstream.on('error', () => client.terminate());
    client.once('close', () => upstream.terminate());
    upstream.once('close', () => client.terminate());
    upstream.once('open', () => {
      if (client.readyState !== WebSocket.OPEN) return upstream.terminate();
      const stream = createWebSocketStream(upstream, { encoding: 'utf8', decodeStrings: false, readableObjectMode: true });
      stream.on('drain', () => client.resume());
      stream.on('error', () => client.terminate());
      routeCodex(client, serviceOptions, {
        lines: stream, exited: new Promise(resolve => upstream.once('close', resolve)),
        available: () => upstream.readyState === WebSocket.OPEN,
        write: line => stream.write(line), close: () => upstream.terminate(),
      });
      client.resume();
    });
  });
  server.listen(path);
  await once(server, 'listening');
  const close = async () => {
    for (const client of sockets.clients) client.terminate();
    await shared.close();
    sockets.close();
    await new Promise(resolve => server.close(resolve));
  };
  try { await chmod(path, 0o600); }
  catch (error) { await close(); throw error; }
  return close;
}
