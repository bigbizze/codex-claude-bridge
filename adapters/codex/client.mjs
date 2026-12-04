import { stockCodex } from '../../session/stock.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Short-lived stdio client for --check and integration fixtures.
export function codexClient(args, { env = process.env, cwd = process.cwd() } = {}) {
  const processHandle = spawn(stockCodex(), [...args, 'app-server', '--stdio'], { cwd, env, stdio: ['pipe','pipe','ignore'] });
  const lines = createInterface({ input: processHandle.stdout });
  const pending = new Map();
  let sequence = 0, failure;
  function fail(error) {
    failure = error;
    for (const finish of pending.values()) finish({ error });
    pending.clear();
  }
  const closed = new Promise(resolve => processHandle.once('close', () => {
    fail(new Error('Codex app-server closed')); resolve();
  }));
  processHandle.on('error', fail); processHandle.stdin.on('error', fail);
  const send = message => processHandle.stdin.write(JSON.stringify(message) + '\n');
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (!message.method) pending.get(message.id)?.(message);
      else if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'No interactive client attached' } });
    } catch (error) { fail(error); }
  });
  function call(method, params = {}) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 30000);
      pending.set(id, message => {
        clearTimeout(timer); pending.delete(id);
        if (message.error) reject(new Error(method + ': ' + message.error.message)); else resolve(message.result);
      });
      send({ id, method, params });
    });
  }
  return { call, lines, async initialize() {
    await call('initialize', { clientInfo: { name: 'codex-claude-bridge', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized', params: {} });
  }, async close() {
    if (!processHandle.stdin.destroyed) processHandle.stdin.end();
    const timer = setTimeout(() => processHandle.kill('SIGKILL'), 2000);
    try { await closed; } finally { clearTimeout(timer); }
  } };
}
