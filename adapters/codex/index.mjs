import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { confirmHistoryChange, trackHistoryRequest } from '../../session/ledger-events.mjs';
import { displaySegments, pendingSegment, readState, syncInProgress } from '../../session/sync.mjs';
import { validId } from '../../session/ledger.mjs';
import { pickerPage, timelineRequest } from './timeline.mjs';
import { geminiRouting } from '../../session/gemini-router.mjs';
import { recoverTerminal } from '../../session/gemini-turn.mjs';

import { createWarnings } from '../../warnings.mjs';

const historyWrites = new Set(['turn/start', 'turn/steer', 'review/start', 'thread/queue/start',
  'thread/shellCommand', 'thread/compact/start', 'thread/fork', 'thread/revert', 'thread/inject_items']);

export function connectCodex(socket, command, args, options) {
  // The TUI owns the terminal, so backend log lines go to a file instead of drawing over it.
  let log = 'inherit';
  if (options.logFile) {
    try { log = openSync(options.logFile, 'a', 0o600); }
    catch (error) {
      createWarnings(options.env?.CODEX_PI_WARNINGS_FILE)(`Cannot open backend log: ${error.message}. Backend stderr is disabled for this connection.`);
      log = 'ignore';
    }
  }
  let backend;
  try { backend = spawn(command, args, { ...options, stdio: ['pipe', 'pipe', log] }); }
  finally { if (typeof log === 'number') closeSync(log); }
  const keyFile = options.env?.CODEX_PI_STATE_KEY_FILE;
  const ledgerDir = keyFile && join(dirname(keyFile), 'threads');
  const historyRequests = new Map();
  const opening = new Map();
  const picker = new Set();
  const paths = new Map();
  const internal = new Map();
  const ownerId = randomUUID();
  const send = value => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value)); };
  const gemini = ledgerDir && options.gemini && geminiRouting({ backend: options.gemini, dir: ledgerDir, ownerId, call, send,
    url: options.captureUrl, token: options.env.CODEX_PI_BRIDGE_TOKEN });
  function call(method, params) {
    if (backend.exitCode !== null || backend.signalCode || backend.stdin.destroyed) return Promise.reject(new Error('Codex writer disconnected'));
    const id = 'bridge-inject-' + randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        internal.delete(id);
        reject(new Error('Codex did not acknowledge Gemini sync. Reconnect to recover.'));
        disconnect();
      }, 30000);
      internal.set(id, message => {
        clearTimeout(timer);
        if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code })); else resolve(message.result);
      });
      backend.stdin.write(JSON.stringify({ method, id, params }) + '\n');
    });
  }
  function recover(threadId) {
    gemini?.own(threadId);
    const path = paths.get(threadId);
    if (!path) throw new Error('Resume this Codex thread before recovering Gemini sync');
    return recoverTerminal({ dir: ledgerDir, threadId, path, ownerId, call });
  }
  const fail = (id, error) => send({ id, error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message } });
  const exited = new Promise(resolve => backend.once('close', resolve));
  const lines = createInterface({ input: backend.stdout, crlfDelay: Infinity });
  const disconnect = () => socket.terminate();
  backend.on('error', error => { console.error(error.message); disconnect(); });
  backend.stdin.on('error', disconnect);
  socket.on('error', disconnect);
  let closing;
  socket.once('close', () => {
    closing = gemini?.close();
    for (const settle of internal.values()) settle({ error: { message: 'Codex writer disconnected' } });
    internal.clear();
    lines.close();
    backend.stdin.end();
    if (backend.kill()) {
      const timer = setTimeout(() => backend.kill('SIGKILL'), 2000);
      exited.then(() => clearTimeout(timer));
    }
  });
  socket.on('message', async (data, binary) => {
    try {
      if (binary) throw new Error('Expected text');
      const text = data.toString();
      if (/[\r\n]/.test(text)) JSON.parse(text);
      let line = text.replace(/[\r\n]/g, ' ');
      if (ledgerDir) {
        const message = JSON.parse(line);
        const { method, id, params } = message;
        if (gemini) {
          try {
            if (await gemini.handle(message)) return;
            if (method === 'initialize') line = JSON.stringify({ ...message, params: { ...params,
              capabilities: { ...params.capabilities, experimentalApi: true } } });
            if (['thread/start','thread/resume'].includes(method) && params.model?.startsWith('gemini/')) {
              line = JSON.stringify({ ...message, params: { ...params, model: null } });
            }
          } catch (error) { fail(id, error); return; }
        }
        if (method === 'thread/resume' || method === 'thread/start') opening.set(id, { method, params });
        if (method === 'thread/list') picker.add(id);
        if (method !== 'thread/resume') {
          try {
            const response = timelineRequest(ledgerDir, method, params, call);
            if (response) {
              void response.then(result => send({ id, result }), error => fail(id, error));
              return;
            }
          } catch (error) { fail(id, error); return; }
        }
        if (historyWrites.has(method) && validId(params?.threadId)) {
          try {
            if (['thread/fork','thread/revert'].includes(method) && displaySegments(ledgerDir, params.threadId).length) {
              throw new Error('Fork and revert are unavailable on a thread with Gemini turns');
            }
            if (syncInProgress(ledgerDir, params.threadId)) throw new Error('Gemini sync in progress for this thread');
            if (pendingSegment(ledgerDir, params.threadId) || readState(ledgerDir, params.threadId).terminal) {
              void recover(params.threadId).then(() => {
                trackHistoryRequest(historyRequests, line);
                backend.stdin.write(line + '\n');
              }, error => fail(id, error));
              return;
            }
          } catch (error) { fail(id, error); return; }
        }
        trackHistoryRequest(historyRequests, line);
      }
      if (!backend.stdin.write(line + '\n')) socket.pause();
    } catch { disconnect(); }
  });
  backend.stdin.on('drain', () => socket.resume());
  void (async () => {
    try {
      for await (const line of lines) {
        if (ledgerDir) {
          const message = JSON.parse(line);
          if (message.method && gemini) {
            const mapped = gemini.notification(message);
            if (mapped !== message) { send(mapped); continue; }
          }
          if (!message.method && internal.has(message.id)) {
            internal.get(message.id)(message);
            internal.delete(message.id);
            continue;
          }
          if (!message.method && picker.delete(message.id) && message.result?.data) {
            void pickerPage(ledgerDir, message.result, call).then(result => send({ ...message, result }), error => fail(message.id, error));
            continue;
          }
          const request = !message.method && opening.get(message.id);
          if (request) opening.delete(message.id);
          if (request && message.result?.thread) {
            const thread = message.result.thread;
            paths.set(thread.id, thread.path);
            try {
              const pending = validId(thread.id) && (pendingSegment(ledgerDir, thread.id) || readState(ledgerDir, thread.id).terminal);
              if (pending || (request.method === 'thread/resume' && displaySegments(ledgerDir, thread.id).length)) {
                void (async () => {
                  if (pending) await recover(thread.id);
                  const result = await timelineRequest(ledgerDir, request.method, { ...request.params, threadId: thread.id },
                    (method, params) => method === 'thread/resume' ? message.result : call(method, params), () => {});
                  const base = result ?? message.result;
                  send({ ...message, result: gemini ? gemini.opened(request.method, request.params, base) : base });
                })().catch(error => fail(message.id, error));
                continue;
              }
              if (gemini) { send({ ...message, result: gemini.opened(request.method, request.params, message.result) }); continue; }
            } catch (error) { fail(message.id, error); continue; }
          }
          confirmHistoryChange(ledgerDir, historyRequests, line);
        }
        await new Promise((resolve, reject) => socket.send(line, error => error ? reject(error) : resolve()));
      }
      socket.close();
    } catch { disconnect(); }
  })();
  return exited.then(() => closing);
}
