import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';

export async function acpCheck(facts, home, cwd, operation, isolated, signal, extraArgs = []) {
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(facts.binary, { signal })) hash.update(chunk);
  if (hash.digest('hex') !== facts.binaryHash) throw new Error('Antigravity binary changed after verification');
  // HOME stays real so agy can read its login (the macOS keychain); --gemini-dir keeps its files in the temp home.
  signal?.throwIfAborted();
  const env = isolated ? process.env : { ...process.env, HOME: home };
  const args = [...(isolated ? ['acp', '--gemini-dir', join(home, '.gemini')] : ['acp']), ...extraArgs];
  const agent = spawn(facts.binary, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let failure;
  agent.on('error', error => { failure = error; });
  agent.stdin.on('error', error => { failure = error; });
  const closed = new Promise(resolve => agent.once('close', resolve));
  const lines = createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
  const bufferedUpdates = [];
  // If an optional update times out, the next RPC must consume the outstanding read.
  let pendingLine;
  async function nextLine(deadline) {
    pendingLine ??= lines.next();
    const line = await (deadline ? Promise.race([pendingLine, deadline]) : pendingLine);
    if (line) pendingLine = undefined;
    return line;
  }
  let sequence = 0;
  async function call(method, params, live) {
    const id = ++sequence;
    const updates = [];
    const startupMs = ['session/new', 'session/load'].includes(method) && params?.mcpServers?.length ? 60000 : 20000;
    let cancelTimer;
    function terminate(reason) {
      clearTimeout(timer);
      failure = reason;
      agent.kill('SIGTERM');
      if (!cancelTimer && agent.exitCode === null && agent.signalCode === null) {
        cancelTimer = setTimeout(() => agent.kill('SIGKILL'), 1500);
      }
    }
    const timer = !live && setTimeout(() => terminate(new Error('Antigravity timeout: ' + method)),
      method === 'session/prompt' ? 90000 : startupMs);
    const callSignal = live?.signal ?? signal;
    function cancel() {
      clearTimeout(timer);
      if (!live || agent.stdin.destroyed || agent.stdin.writableEnded) {
        terminate(callSignal.reason);
        return;
      }
      agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: params.sessionId } }) + '\n');
      if (!cancelTimer) cancelTimer = setTimeout(() => agent.kill('SIGKILL'), 15000);
    }
    try {
      callSignal?.throwIfAborted();
      callSignal?.addEventListener('abort', cancel, { once: true });
      agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const next = await nextLine();
        if (next.done) throw failure ?? new Error('Antigravity exited during ' + method);
        const message = JSON.parse(next.value);
        if (message.method === 'session/update') {
          if (params.sessionId != null && message.params.sessionId === params.sessionId) {
            if (live) live.update(message.params.update); else updates.push(message.params.update);
          } else {
            bufferedUpdates.push({ sessionId: message.params.sessionId, update: message.params.update });
          }
        } else if (message.method === 'session/request_permission' && message.id !== undefined && live) {
          const result = message.params.sessionId === params.sessionId ? await Promise.race([live.permission(message.params),
            closed.then(() => { throw new Error('Antigravity exited during permission request'); })]) : { outcome: { outcome: 'cancelled' } };
          agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
        }
        else if (message.method && message.id !== undefined) throw new Error('Unexpected ACP client request: ' + message.method);
        else if (!message.method && message.id === id) {
          if (message.error) throw Object.assign(new Error(method + ': ' + message.error.message), { code: message.error.code, data: message.error.data });
          return { result: message.result, updates };
        }
      }
    } finally { clearTimeout(timer); clearTimeout(cancelTimer); callSignal?.removeEventListener('abort', cancel); }
  }
  async function waitUpdate(sessionId, predicate, timeoutMs = 2000) {
    const matchIndex = bufferedUpdates.findIndex(entry => (entry.sessionId == null || entry.sessionId === sessionId) && predicate(entry.update));
    if (matchIndex >= 0) return bufferedUpdates.splice(matchIndex, 1)[0].update;
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
    const abort = () => { failure = signal.reason; agent.kill('SIGKILL'); };
    try {
      signal?.throwIfAborted();
      signal?.addEventListener('abort', abort, { once: true });
      for (;;) {
        const next = await nextLine(deadline);
        if (!next) return null;
        if (next.done) throw failure ?? new Error('Antigravity exited while waiting for update');
        const message = JSON.parse(next.value);
        if (message.method === 'session/update') {
          if ((message.params.sessionId == null || message.params.sessionId === sessionId) && predicate(message.params.update)) return message.params.update;
          bufferedUpdates.push({ sessionId: message.params.sessionId, update: message.params.update });
        }
      }
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  try {
    const { result } = await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (result?.protocolVersion !== 1 || !result.agentCapabilities?.loadSession) throw new Error('Incompatible Antigravity ACP session/load capability');
    return await operation(call, result.agentCapabilities, waitUpdate);
  } finally {
    agent.stdin.end();
    agent.kill();
    const timer = setTimeout(() => agent.kill('SIGKILL'), 1500);
    try { await closed; } finally { clearTimeout(timer); }
  }
}
