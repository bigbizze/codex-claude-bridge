import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { changeHistory } from '../../session/ledger-events.mjs';
import { displaySegments, pendingSegment, readState, syncInProgress } from '../../session/sync.mjs';
import { stopProcessGroup } from '../../session/process-group.mjs';
import { validId } from '../../session/ledger.mjs';
import { pickerPage, revertedTimeline, timelineRequest } from './timeline.mjs';
import { readOptionalGoal } from '../../session/gemini-goal.mjs';
import { geminiRouting } from '../../session/gemini-router.mjs';
import { recoverTerminal } from '../../session/gemini-turn.mjs';

import { createWarnings } from '../../warnings.mjs';

const historyWrites = new Set(['turn/start', 'turn/steer', 'review/start', 'thread/queue/start',
  'thread/shellCommand', 'thread/compact/start', 'thread/fork', 'thread/revert', 'thread/inject_items',
  'thread/goal/set', 'thread/goal/clear']);

function userThread(params) {
  return !params.ephemeral && !params.experimentalPredictionMode && (!params.threadSource || params.threadSource === 'user');
}

function launchParams(params, launch) {
  if (!launch || !userThread(params)) return params;
  const { approvalPolicy, approvalsReviewer } = launch.settings;
  return { ...params, ...(launch.sandbox && { permissions: null, sandbox: launch.sandbox }),
    ...(approvalPolicy && { approvalPolicy }), ...(approvalsReviewer && { approvalsReviewer }) };
}

function verifyPermissions(settings, result) {
  if (settings && ((settings.approvalPolicy && settings.approvalPolicy !== result.approvalPolicy) ||
      (settings.approvalsReviewer && settings.approvalsReviewer !== result.approvalsReviewer) ||
      (settings.sandboxPolicy && settings.sandboxPolicy.type !== result.sandbox?.type))) {
    throw new Error('Codex did not apply the requested permissions');
  }
}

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
  // Either endpoint can exit first. Helpers can keep stdout open after the backend exits.
  const stopping = new Promise(resolve => {
    backend.once('exit', resolve);
    backend.once('error', resolve);
    socket.once('close', resolve);
  }).then(() => stopProcessGroup(backend.pid));
  const routed = routeCodex(socket, { ...options, writerGroup: backend.pid }, {
    lines, exited, available: () => backend.exitCode === null && !backend.signalCode && !backend.stdin.destroyed,
    write: line => backend.stdin.write(line + '\n'),
    close() {
      lines.close();
      backend.stdin.end();
    },
  });
  return Promise.all([routed, stopping]);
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
  const heldGoalUpdates = new Map();
  const ownerId = randomUUID();
  const send = value => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value)); };
  const gemini = ledgerDir && options.gemini && geminiRouting({ shared: options.shared, writerGroup: options.writerGroup, backend: options.gemini, dir: ledgerDir, ownerId, call, send,
    url: options.captureUrl, token: options.env.CODEX_PI_BRIDGE_TOKEN, recover });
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
        if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code, data: message.error.data })); else resolve(message.result);
      });
      transport.write(JSON.stringify({ method, id, params }));
    });
  }
  function recover(threadId) {
    if (gemini?.isRunning(threadId)) throw new Error('Finish the active Gemini turn before recovering it');
    const path = paths.get(threadId);
    if (!path) throw new Error('Resume this Codex thread before recovering Gemini sync');
    gemini?.own(threadId);
    return recoverTerminal({ dir: ledgerDir, threadId, path, ownerId, call, sharedServer: Boolean(options.shared), writerGroup: options.writerGroup });
  }
  const fail = (id, error) => send({ id, error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message,
    ...(error.data !== undefined && { data: error.data }) } });
  const disconnect = () => socket.terminate();
  socket.on('error', disconnect);
  const closing = new Promise(resolve => socket.once('close', () => {
    const closed = gemini?.close();
    for (const settle of internal.values()) settle({ error: { message: 'Codex writer disconnected' } });
    internal.clear();
    transport.close();
    resolve(closed);
  }));
  async function dispatch(line, message) {
    if (socket.readyState !== socket.OPEN) return;
    const { method, id } = message;
    let params = message.params;
    let openedId;
    let finishAttach;
    let holdThreadId;
    try {
      if (ledgerDir && method) {
        if (options.shared && (method === 'thread/resume' || method === 'thread/fork')) {
          if (!validId(params?.threadId) || params.history != null) {
            throw new Error('The shared service requires a saved thread ID for resume and fork');
          }
          if (params.path) {
            // Native Codex can choose the path over the ID. Keep the operation on the queued thread.
            const { thread } = await call('thread/read', { threadId: params.threadId });
            if (thread.path !== params.path) throw new Error('Rollout path does not match the requested thread');
            const { path, ...byId } = params;
            params = byId;
          }
        }
        if (options.shared && ['thread/settings/update', 'turn/settings/update'].includes(method) && gemini?.isRunning(params?.threadId)) {
          throw new Error('Finish or interrupt the active Gemini turn first');
        }
        if (gemini && await gemini.handle(message)) return;
        if (method === 'initialize' && gemini) line = JSON.stringify({ ...message, params: { ...params,
          capabilities: { ...params.capabilities, experimentalApi: true } } });
        if (method === 'thread/start' || method === 'thread/resume') {
          const selection = method === 'thread/resume' && resumeModel && !params?.model ? { ...params, model: resumeModel } : params ?? {};
          const forwarded = gemini && selection.model?.startsWith('gemini/') ? { ...selection, model: null } : selection;
          const starting = method === 'thread/start' && userThread(forwarded);
          // The remote TUI supplies its local workspace-write default even on a full-access service.
          // A launcher lease records the options the user actually passed.
          const launch = starting && options.launch && options.fullAccessDefault
            ? { sandbox: options.launch.sandbox ?? 'danger-full-access',
                settings: { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never', ...options.launch.settings } }
            : options.launch;
          const settings = userThread(forwarded) && launch?.settings;
          const active = method === 'thread/resume' && options.shared?.running.get(params.threadId);
          if (active) {
            const readFields = ['threadId', 'excludeTurns', 'initialTurnsPage', 'historyMode', 'persistExtendedHistory'];
            if (settings?.approvalsReviewer || (settings?.sandboxPolicy && settings.sandboxPolicy.type !== active.sandbox?.type) ||
                (settings?.approvalPolicy && settings.approvalPolicy !== active.approvalPolicy) ||
                Object.entries(selection).some(([key, value]) => value != null && !readFields.includes(key))) {
              throw new Error('Resume the active Gemini thread by ID without overrides');
            }
          }
          const defaults = starting && options.fullAccessDefault
            ? { ...(!forwarded.permissions && !forwarded.sandbox && { sandbox: 'danger-full-access' }), ...(!forwarded.approvalPolicy && { approvalPolicy: 'never' }) } : {};
          if (method === 'thread/resume' && params?.threadId) {
            holdThreadId = params.threadId;
            heldGoalUpdates.set(holdThreadId, { latest: null });
          }
          const base = await call(method, starting ? launchParams({ ...forwarded, ...defaults }, launch) : forwarded);
          openedId = base.thread.id;
          if (method === 'thread/resume' && !holdThreadId) {
            holdThreadId = openedId;
            heldGoalUpdates.set(holdThreadId, { latest: null });
          }
          if (!active && settings && userThread(base.thread)) {
            if (method === 'thread/resume' && Object.keys(settings).length) {
              const threadId = base.thread.id;
              await call('thread/settings/update', { threadId, ...settings });
              const updated = await call('thread/resume', { threadId, excludeTurns: true });
              Object.assign(base, { approvalPolicy: updated.approvalPolicy, approvalsReviewer: updated.approvalsReviewer, sandbox: updated.sandbox,
                activePermissionProfile: updated.activePermissionProfile });
            }
            verifyPermissions(settings, base);
          }
          const thread = base.thread;
          if (!options.shared && gemini?.isRunning(thread.id)) throw new Error('Finish the active Gemini turn before resuming');
          paths.set(thread.id, thread.path);
          if (!gemini?.isRunning(thread.id)) {
            const threadState = readState(ledgerDir, thread.id);
            if (pendingSegment(ledgerDir, thread.id) || threadState.terminal) await recover(thread.id);
            if (gemini && readState(ledgerDir, thread.id).goalRun) await gemini.reconcileGoalRun(thread.id, call);
          }
          let openSelection = selection;
          let activeGoalWarning;
          if (gemini && method === 'thread/resume' && !gemini.isRunning(thread.id) && userThread(base.thread)) {
            const wantsGemini = selection.model?.startsWith('gemini/') || (!selection.model && readState(ledgerDir, thread.id).selection);
            if (wantsGemini) {
              const goal = await readOptionalGoal(call, thread.id);
              if (goal?.status === 'active') {
                openSelection = { ...selection, model: base.model ?? '__native__' };
                activeGoalWarning = 'Thread resumed with an active Codex goal; pause it before switching to Gemini';
              }
            }
          }
          if (gemini && method === 'thread/resume') finishAttach = options.shared?.stageAttach(thread.id, send);
          const merged = method === 'thread/resume' && await timelineRequest(ledgerDir, method, { ...params, threadId: thread.id },
            (name, args) => name === method ? base : call(name, args), () => {});
          if (socket.readyState !== socket.OPEN) return;
          const result = gemini ? gemini.opened(method, openSelection, base) : base;
          if (method === 'thread/resume') resumeModel = undefined;
          if (merged) {
            result.thread = { ...merged.thread, model: result.thread.model, modelProvider: result.thread.modelProvider };
            Object.assign(result, { turnsBackwardsCursor: merged.turnsBackwardsCursor, itemsBackwardsCursor: merged.itemsBackwardsCursor });
            if (merged.initialTurnsPage) result.initialTurnsPage = merged.initialTurnsPage;
          }
          send({ id, result });
          if (holdThreadId) {
            const held = heldGoalUpdates.get(holdThreadId)?.latest;
            heldGoalUpdates.delete(holdThreadId);
            holdThreadId = undefined;
            if (held) send(gemini ? gemini.notification(held) : held);
          }
          finishAttach?.(true); finishAttach = undefined;
          if (activeGoalWarning) send({ method: 'warning', params: { threadId: thread.id, message: activeGoalWarning } });
          return;
        }
        if (method === 'thread/list') picker.add(id);
        const timeline = timelineRequest(ledgerDir, method, params, call);
        if (timeline) { send({ id, result: await timeline }); return; }
        if (historyWrites.has(method) && validId(params?.threadId)) {
          const state = readState(ledgerDir, params.threadId);
          if (state.selection || state.segments.length || state.terminal || state.goalRun) gemini?.own(params.threadId);
          if (gemini?.isRunning(params.threadId)) throw new Error('Finish or interrupt the active Gemini turn first');
          if (syncInProgress(ledgerDir, params.threadId)) throw new Error('Gemini sync in progress for this thread');
          if (state.segments.some(segment => segment.pendingSync) || state.terminal) await recover(params.threadId);
          if (gemini && readState(ledgerDir, params.threadId).goalRun) await gemini.reconcileGoalRun(params.threadId, call);
          if (method === 'thread/fork' || method === 'thread/revert') {
            if (method === 'thread/revert') {
              const base = await changeHistory(ledgerDir, method, params, call);
              send({ id, result: await revertedTimeline(ledgerDir, params.threadId, base, call) }); return;
            }
            // Codex cannot open a Gemini model. Keep an explicit non-Gemini model.
            const geminiModel = params.model?.startsWith('gemini/');
            const forwarded = gemini && (geminiModel || params.modelProvider === 'antigravity')
              ? { ...params, model: geminiModel ? null : params.model, modelProvider: null } : params;
            const base = await changeHistory(ledgerDir, method, launchParams(forwarded, options.launch), call, targetId => {
              openedId = targetId;
              holdThreadId = targetId;
              heldGoalUpdates.set(holdThreadId, { latest: null });
            });
            if (socket.readyState !== socket.OPEN) return;
            openedId = base.thread.id;
            if (userThread(params)) verifyPermissions(options.launch?.settings, base);
            paths.set(openedId, base.thread.path);
            // Add the fork's Gemini turns to the reply, as thread/resume does. Read them before
            // gemini.opened takes the thread, so a failed read leaves no lock or subscription.
            const merged = await timelineRequest(ledgerDir, 'thread/read', { threadId: openedId, includeTurns: !params.excludeTurns },
              (name, args) => name === 'thread/read' ? { thread: base.thread } : call(name, args));
            if (socket.readyState !== socket.OPEN) return;
            const result = gemini ? gemini.opened(method, params, base) : base;
            if (gemini && params.deferGoalContinuation && result.model?.startsWith('gemini/')) {
              const goal = await readOptionalGoal(call, openedId);
              if (goal?.status === 'active') {
                await call('thread/goal/set', { threadId: openedId, status: 'paused', origin: 'automatic' });
              }
            }
            if (merged) result.thread = { ...merged.thread, model: result.thread.model, modelProvider: result.thread.modelProvider };
            send({ id, result });
            if (holdThreadId) {
              const held = heldGoalUpdates.get(holdThreadId)?.latest;
              heldGoalUpdates.delete(holdThreadId);
              holdThreadId = undefined;
              if (held) send(gemini ? gemini.notification(held) : held);
            }
            return;
          }
          if (options.shared?.writers.has(params.threadId)) {
            send({ id, result: await call(method, params) }); return;
          }
        }
      } else if (gemini && await gemini.handle(message)) return;
      if (!transport.write(line)) socket.pause();
    } catch (error) {
      // The TUI replaces a settings error with its own generic text, so show the reason as a warning too.
      if (['thread/settings/update', 'turn/settings/update'].includes(method)) {
        send({ method: 'warning', params: { threadId: params?.threadId ?? null, message: 'Cannot change settings: ' + error.message } });
      }
      fail(id, error);
    }
    finally {
      finishAttach?.(false);
      if (holdThreadId) heldGoalUpdates.delete(holdThreadId);
      if (openedId) options.shared?.release(openedId);
    }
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
      next.finally(() => {
        if (pending.get(key) === next) {
          pending.delete(key);
          options.shared?.release(key);
        }
      });
    } catch { disconnect(); }
  });
  void (async () => {
    try {
      for await (const line of lines) {
        if (ledgerDir) {
          const message = JSON.parse(line);
          if (message.method === 'thread/goal/updated' && heldGoalUpdates.has(message.params?.threadId)) {
            heldGoalUpdates.get(message.params.threadId).latest = message;
            continue;
          }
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
  return Promise.all([exited, closing]);
}
