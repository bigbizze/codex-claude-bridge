import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { createReadStream, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

// On macOS agy keeps its login in the user keychain, which it finds through $HOME/Library/Keychains.
function linkKeychains(home) {
  if (process.platform !== 'darwin') return;
  const target = join(homedir(), 'Library', 'Keychains');
  const link = join(home, 'Library', 'Keychains');
  if (!existsSync(target) || existsSync(link)) return;
  mkdirSync(join(home, 'Library'), { recursive: true });
  symlinkSync(target, link);
}

export async function acpCheck(facts, home, cwd, operation, isolated) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(facts.binary)) hash.update(chunk);
  if (hash.digest('hex') !== facts.binaryHash) throw new Error('Antigravity binary changed after verification');
  if (isolated) linkKeychains(home);
  const env = isolated ? { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'), XDG_DATA_HOME: join(home, 'data') }
    : { ...process.env, HOME: home };
  const agent = spawn(facts.binary, ['acp'], { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let failure;
  agent.on('error', error => { failure = error; });
  agent.stdin.on('error', error => { failure = error; });
  const closed = new Promise(resolve => agent.once('close', resolve));
  const lines = createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  async function call(method, params, live) {
    const id = ++sequence;
    const updates = [];
    const timer = !live && setTimeout(() => { failure = new Error('Antigravity timeout: ' + method); agent.kill('SIGKILL'); },
      method === 'session/prompt' ? 90000 : 20000);
    let cancelTimer;
    function cancel() {
      agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: params.sessionId } }) + '\n');
      cancelTimer = setTimeout(() => agent.kill('SIGKILL'), 15000);
    }
    try {
      live?.signal.throwIfAborted();
      live?.signal.addEventListener('abort', cancel, { once: true });
      agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const next = await lines.next();
        if (next.done) throw failure ?? new Error('Antigravity exited during ' + method);
        const message = JSON.parse(next.value);
        if (message.method === 'session/update' && message.params.sessionId === params.sessionId) {
          if (live) live.update(message.params.update); else updates.push(message.params.update);
        } else if (message.method === 'session/request_permission' && message.id !== undefined && live) {
          const result = message.params.sessionId === params.sessionId ? await Promise.race([live.permission(message.params),
            closed.then(() => { throw new Error('Antigravity exited during permission request'); })]) : { outcome: { outcome: 'cancelled' } };
          agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
        }
        else if (message.method && message.id !== undefined) throw new Error('Unexpected ACP client request: ' + message.method);
        else if (!message.method && message.id === id) {
          if (message.error) throw new Error(method + ': ' + message.error.message);
          return { result: message.result, updates };
        }
      }
    } finally { clearTimeout(timer); clearTimeout(cancelTimer); live?.signal.removeEventListener('abort', cancel); }
  }
  try {
    const { result } = await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (result?.protocolVersion !== 1 || !result.agentCapabilities?.loadSession) throw new Error('Incompatible Antigravity ACP session/load capability');
    return await operation(call);
  } finally {
    agent.stdin.end();
    agent.kill();
    const timer = setTimeout(() => agent.kill('SIGKILL'), 1500);
    try { await closed; } finally { clearTimeout(timer); }
  }
}
