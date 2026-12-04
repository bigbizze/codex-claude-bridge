import { once } from 'node:events';
import { chmod, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { validatePolicy } from './launch-policy.mjs';
import { dirname, join } from 'node:path';
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws';

import { sharedGeminiRuntime } from './control.mjs';
import { routeCodex } from '../adapters/codex/index.mjs';

export async function listenSharedService(path, nativePath, options = {}) {
  const directory = await stat(dirname(path));
  if (directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw new Error('The public socket needs a private directory owned by the current user.');
  }
  const shared = sharedGeminiRuntime(nativePath);
  const close = await listen(path, nativePath, { ...options, shared }, true);
  return async () => { await close(); await shared.close(); };
}

async function listen(path, nativePath, serviceOptions, allowLaunch) {
  const server = createServer((_request, response) => response.writeHead(404).end());
  const leases = new Set();
  let nextLease = 0;
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (client, req) => {
    if (allowLaunch && req.url === '/launch') {
      const closed = once(client, 'close').catch(() => {});
      client.once('message', data => {
        const lease = (async () => {
          const policy = JSON.parse(data.toString());
          const settings = validatePolicy(policy);
          const socket = join(dirname(nativePath), 'l' + (++nextLease).toString(36));
          const stop = await listen(socket, nativePath, { ...serviceOptions, launch: { settings, sandbox: policy.sandbox } }, false);
          try {
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ socket }));
            await closed;
          } finally { await stop(); }
        })().catch(error => client.close(1008, Buffer.from(error.message).subarray(0, 120).toString('utf8')));
        leases.add(lease);
        lease.finally(() => leases.delete(lease));
      });
      return;
    }
    client.pause();
    const upstream = new WebSocket('ws+unix://' + nativePath + ':/');
    client.on('error', () => client.terminate());
    upstream.on('error', () => client.terminate());
    client.once('close', () => upstream.terminate());
    const closedBeforeOpen = () => client.terminate();
    upstream.once('close', closedBeforeOpen);
    upstream.once('open', () => {
      upstream.off('close', closedBeforeOpen);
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
    sockets.close();
    const closed = new Promise(resolve => server.close(resolve));
    for (const client of sockets.clients) client.terminate();
    await Promise.all([...leases, closed]);
  };
  try { await chmod(path, 0o600); }
  catch (error) { await close(); throw error; }
  return close;
}
