import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { listenSharedService } from '../session/shared-service.mjs';
import { EventEmitter, once, on } from 'node:events';
import { join } from 'node:path';
import WebSocket from 'ws';
import { codexClient } from '../adapters/codex/client.mjs';
import { listenShim } from '../session/shim.mjs';

export async function testClient(args, options) {
  if (options.env.CODEX_BRIDGE_SHARED_TEST === '1') {
    const native = join(options.cwd, 'native.sock'), path = join(options.cwd, 'shared.sock');
    const command = options.env.CODEX_BRIDGE_STOCK_CODEX || 'codex';
    const daemon = spawn(command, [...args, 'app-server', '--listen', 'unix://' + native],
      { ...options, detached: true, stdio: 'ignore' });
    const exited = once(daemon, 'close');
    let close;
    async function shutdown() {
      if (close) await close();
      daemon.kill();
      await exited;
    }
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(native)) {
        if (Date.now() >= deadline || daemon.exitCode !== null) throw new Error('Native fixture socket unavailable');
        await sleep(25);
      }
      close = await listenSharedService(path, native, { ...options, writerGroup: daemon.pid });
      return { ...await socketClient(path, '/', shutdown), writerGroup: daemon.pid };
    } catch (error) { await shutdown(); throw error; }
  }
  if (options.env.CODEX_BRIDGE_GEMINI !== '1') return codexClient(args, options);
  const path = join(options.cwd, 'shim.sock');
  const close = await listenShim(path, [...args, 'app-server', '--stdio'], options);
  return socketClient(path, '/rpc', close);
}

export async function socketClient(path, route = '/', close = async () => {}) {
  const socket = new WebSocket(`ws+unix://${path}:${route}`);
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
  async function disconnect() {
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = once(socket, 'close');
    socket.close();
    await closed;
  }
  let shutdown;
  return { lines, call, disconnect, answer(id, result) { socket.send(JSON.stringify({ id, result })); }, async initialize() {
    await call('initialize', { clientInfo: { name: 'bridge-test', version: '1' }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized' }));
  }, async close() {
    await disconnect();
    await (shutdown ??= close());
  } };
}
