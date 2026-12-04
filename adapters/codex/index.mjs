import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { changeHistory } from '../../session/ledger-events.mjs';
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
  try { backend = spawn(command, args, { ...options, detached: true, stdio: ['pipe', 'pipe', log] }); }
  finally { if (typeof log === 'number') closeSync(log); }
  const exited = new Promise(resolve => backend.once('close', resolve));
  const lines = createInterface({ input: backend.stdout, crlfDelay: Infinity });
  backend.on('error', error => { console.error(error.message); socket.terminate(); });
  backend.stdin.on('error', () => socket.terminate());
  backend.stdin.on('drain', () => socket.resume());
  return routeCodex(socket, { ...options, writerGroup: backend.pid }, {
    lines, exited, available: () => backend.exitCode === null && !backend.signalCode && !backend.stdin.destroyed,
    write: line => backend.stdin.write(line + '\n'),
    close() {
      lines.close();
      backend.stdin.end();
      if (backend.kill()) {
        const timer = setTimeout(() => backend.kill('SIGKILL'), 2000);
        exited.then(() => clearTimeout(timer));
      }
    },
  });
}

export function routeCodex(socket, options, transport) {
  const { lines, exited } = transport;
  const keyFile = options.env?.CODEX_PI_STATE_KEY_FILE;
  const ledgerDir = keyFile && join(dirname(keyFile), 'threads');
  const pending = options.shared?.pending ?? new Map();
  let resumeModel = options.explicitModel;
  const picker = new Set();
  const paths = new Map();
  const internal = new Map();
  const ownerId = randomUUID();
  const send = value => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value)); };
  const gemini = ledgerDir && options.gemini && geminiRouting({ shared: options.shared, writerGroup: options.writerGroup, backend: options.gemini, dir: ledgerDir, ownerId, call, send,
    url: options.captureUrl, token: options.env.CODEX_PI_BRIDGE_TOKEN });
  function call(method, params) {
    if (!transport.available()) return Promise.reject(new Error('Codex writer disconnected'));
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
      transport.write(JSON.stringify({ method, id, params }));
    });
  }
  function recover(threadId) {
    if (gemini?.isRunning(threadId)) throw new Error('Finish the active Gemini turn before recovering it');
    gemini?.own(threadId);
    const path = paths.get(threadId);
    if (!path) throw new Error('Resume this Codex thread before recovering Gemini sync');
    return recoverTerminal({ dir: ledgerDir, threadId, path, ownerId, call, sharedServer: Boolean(options.shared), writerGroup: options.writerGroup });
  }
  const fail = (id, error) => send({ id, error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message } });
  const disconnect = () => socket.terminate();
  socket.on('error', disconnect);
  let closing;
  socket.once('close', () => {
    closing = gemini?.close();
    for (const settle of internal.values()) settle({ error: { message: 'Codex writer disconnected' } });
    internal.clear();
    transport.close();
  });
  async function dispatch(line, message) {
    if (socket.readyState !== socket.OPEN) return;
    const { method, id, params } = message;
    let finishAttach;
    try {
      if (ledgerDir && method) {
        if (options.shared && method === 'thread/settings/update' && gemini?.isRunning(params?.threadId)) {
          throw new Error('Finish or interrupt the active Gemini turn first');
        }
        if (gemini && await gemini.handle(message)) return;
        if (method === 'initialize' && gemini) line = JSON.stringify({ ...message, params: { ...params,
          capabilities: { ...params.capabilities, experimentalApi: true } } });
        if (method === 'thread/start' || method === 'thread/resume') {
          const selection = method === 'thread/resume' && resumeModel && !params?.model ? { ...params, model: resumeModel } : params ?? {};
          const forwarded = gemini && selection.model?.startsWith('gemini/') ? { ...selection, model: null } : selection;
          const launch = options.launch;
          const userThread = !forwarded.ephemeral && (!forwarded.threadSource || forwarded.threadSource === 'user');
          const starting = method === 'thread/start' && userThread;
          const settings = starting && launch && options.fullAccessDefault
            ? { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never', ...launch.settings }
            : userThread && launch?.settings;
          const active = method === 'thread/resume' && options.shared?.running.get(params?.threadId);
          if (method === 'thread/resume' && options.shared?.running.size && !params?.threadId) {
            throw new Error('Resume by thread ID while a Gemini turn is active');
          }
          if (active) {
            const readFields = ['threadId', 'excludeTurns', 'initialTurnsPage', 'historyMode', 'persistExtendedHistory'];
            if ((settings?.sandboxPolicy && settings.sandboxPolicy.type !== active.sandbox?.type) ||
                (settings?.approvalPolicy && settings.approvalPolicy !== active.approvalPolicy) ||
                Object.entries(selection).some(([key, value]) => value != null && !readFields.includes(key))) {
              throw new Error('Resume the active Gemini thread by ID without overrides');
            }
          }
          const defaults = starting && options.fullAccessDefault
            ? { ...(!forwarded.permissions && !forwarded.sandbox && { sandbox: 'danger-full-access' }), ...(!forwarded.approvalPolicy && { approvalPolicy: 'never' }) } : {};
          const base = await call(method, starting ? { ...forwarded, ...defaults,
            ...(settings?.sandboxPolicy && { permissions: null, sandbox: launch.sandbox ?? 'danger-full-access' }),
            ...(settings?.approvalPolicy && { approvalPolicy: settings.approvalPolicy }) } : forwarded);
          if (!active && settings && (!base.thread.threadSource || base.thread.threadSource === 'user')) {
            if (method === 'thread/resume' && Object.keys(settings).length) {
              const threadId = base.thread.id;
              await call('thread/settings/update', { threadId, ...settings });
              const updated = await call('thread/resume', { threadId, excludeTurns: true });
              Object.assign(base, { approvalPolicy: updated.approvalPolicy, sandbox: updated.sandbox,
                activePermissionProfile: updated.activePermissionProfile });
            }
            if ((settings.approvalPolicy && settings.approvalPolicy !== base.approvalPolicy) ||
                (settings.sandboxPolicy && settings.sandboxPolicy.type !== base.sandbox?.type)) {
              throw new Error('Codex did not apply the requested permissions');
            }
          }
          const thread = base.thread;
          if (!options.shared && gemini?.isRunning(thread.id)) throw new Error('Finish the active Gemini turn before resuming');
          paths.set(thread.id, thread.path);
          if (!gemini?.isRunning(thread.id) && (pendingSegment(ledgerDir, thread.id) || readState(ledgerDir, thread.id).terminal)) await recover(thread.id);
          if (gemini && method === 'thread/resume') finishAttach = options.shared?.stageAttach(thread.id, send);
          const merged = method === 'thread/resume' && await timelineRequest(ledgerDir, method, { ...params, threadId: thread.id },
            (name, args) => name === method ? base : call(name, args), () => {});
          if (socket.readyState !== socket.OPEN) return;
          const result = gemini ? gemini.opened(method, selection, base) : base;
          if (method === 'thread/resume') resumeModel = undefined;
          if (merged) {
            result.thread = { ...merged.thread, model: result.thread.model, modelProvider: result.thread.modelProvider };
            Object.assign(result, { turnsBackwardsCursor: merged.turnsBackwardsCursor, itemsBackwardsCursor: merged.itemsBackwardsCursor });
            if (merged.initialTurnsPage) result.initialTurnsPage = merged.initialTurnsPage;
          }
          send({ id, result });
          finishAttach?.(true); finishAttach = undefined;
          return;
        }
        if (method === 'thread/list') picker.add(id);
        const timeline = timelineRequest(ledgerDir, method, params, call);
        if (timeline) { send({ id, result: await timeline }); return; }
        if (historyWrites.has(method) && validId(params?.threadId)) {
          const state = readState(ledgerDir, params.threadId);
          if (state.selection || state.segments.length || state.terminal) gemini?.own(params.threadId);
          if (gemini?.isRunning(params.threadId)) throw new Error('Finish or interrupt the active Gemini turn first');
          if (syncInProgress(ledgerDir, params.threadId)) throw new Error('Gemini sync in progress for this thread');
          if (state.segments.some(segment => segment.pendingSync) || state.terminal) await recover(params.threadId);
          if (method === 'thread/fork' || method === 'thread/revert') {
            if (displaySegments(ledgerDir, params.threadId).length) throw new Error('Fork and revert are unavailable on a thread with Gemini turns');
            const policy = method === 'thread/fork' && options.launch;
            const forkParams = policy ? { ...params,
              ...(policy.sandbox && { permissions: null, sandbox: policy.sandbox }),
              ...(policy.settings.approvalPolicy && { approvalPolicy: policy.settings.approvalPolicy }) } : params;
            send({ id, result: await changeHistory(ledgerDir, method, forkParams, call) }); return;
          }
        }
      } else if (gemini && await gemini.handle(message)) return;
      if (!transport.write(line)) socket.pause();
    } catch (error) { fail(id, error); }
    finally { finishAttach?.(false); }
  }
  socket.on('message', (data, binary) => {
    try {
      if (binary) throw new Error('Expected text');
      const line = data.toString().replace(/[\r\n]/g, ' ');
      const message = JSON.parse(line);
      const key = message.params?.threadId;
      if (!ledgerDir || !key || !message.method || message.method === 'turn/interrupt') {
        void dispatch(line, message);
        return;
      }
      // Order state changes on one thread without blocking replies, interrupts or other threads.
      if (message.method === 'thread/unsubscribe') gemini?.beginUnsubscribe(key);
      const previous = pending.get(key);
      const next = previous ? previous.then(() => dispatch(line, message)) : dispatch(line, message);
      pending.set(key, next);
      next.finally(() => { if (pending.get(key) === next) pending.delete(key); });
    } catch { disconnect(); }
  });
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

        }
        await new Promise((resolve, reject) => socket.send(line, error => error ? reject(error) : resolve()));
      }
      socket.close();
    } catch { disconnect(); }
  })();
  return exited.then(() => closing);
}
