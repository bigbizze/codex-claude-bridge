import { EventEmitter, once, on } from 'node:events';
import { join } from 'node:path';
import WebSocket from 'ws';
import { codexClient } from '../adapters/codex/client.mjs';
import { listenShim } from '../session/shim.mjs';

export async function testClient(args, options) {
  if (options.env.CODEX_BRIDGE_GEMINI !== '1') return codexClient(args, options);
  const path = join(options.cwd, 'shim.sock');
  const close = await listenShim(path, [...args, 'app-server', '--stdio'], options);
  const socket = new WebSocket(`ws+unix://${path}:/rpc`);
  await once(socket, 'open');
  const lines = new EventEmitter();
  socket.on('message', data => lines.emit('line', data.toString()));
  let nextId = 0;
  async function call(method, params = {}) {
    const id = ++nextId;
    const replies = on(lines, 'line', { signal: AbortSignal.timeout(30000) });
    try {
      socket.send(JSON.stringify({ id, method, params }));
      for await (const [line] of replies) {
        const message = JSON.parse(line);
        if (message.method || message.id !== id) continue;
        if (message.error) throw new Error(message.error.message);
        return message.result;
      }
    } finally { await replies.return(); }
  }
  return { lines, call, async initialize() {
    await call('initialize', { clientInfo: { name: 'bridge-test', version: '1' }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized' }));
  }, async close() {
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = once(socket, 'close');
    socket.close();
    await closed;
    await close();
  } };
}
