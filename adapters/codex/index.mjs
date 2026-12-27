import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, openSync, renameSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { changeHistory } from '../../session/ledger-events.mjs';
import { displaySegments, readState, syncInProgress, updateThreadState } from '../../session/sync.mjs';
import { stopProcessGroup } from '../../session/process-group.mjs';
import { validId } from '../../session/ledger.mjs';
import { pickerPage, revertedTimeline, timelineRequest } from './timeline.mjs';
import { readOptionalGoal } from '../../session/gemini-goal.mjs';
import { activeTurnMessage, geminiRouting, isMutatingMethod } from '../../session/gemini-router.mjs';
import { recoverTerminal } from '../../session/gemini-turn.mjs';

import { createWarnings } from '../../warnings.mjs';
import { mcpConfig } from '../../session/launch-policy.mjs';

const warnOnError = new Set(['thread/goal/set', 'thread/goal/clear', 'thread/settings/update']);
// The TUI must get these after the reply that opens the thread. Before it, settings still name the Codex model.
const heldMethods = new Set(['thread/goal/updated', 'thread/settings/updated']);
const fatalOnError = new Set(['thread/compact/start', 'review/start']);

function sanitizeLogMessage(error) {
  const raw = typeof error?.message === 'string' ? error.message : String(error ?? 'Unknown error');
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500);
}

function userThread(params) {
  return !params.ephemeral && !params.experimentalPredictionMode && (!params.threadSource || params.threadSource === 'user');
}

function launchParams(params, launch) {
  if (!launch || !userThread(params)) return params;
  const { approvalPolicy, approvalsReviewer } = launch.settings;
  return { ...mcpParams(params, launch), ...(launch.sandbox && { permissions: null, sandbox: launch.sandbox }),
    ...(approvalPolicy && { approvalPolicy }), ...(approvalsReviewer && { approvalsReviewer }) };
}

function mcpParams(params, launch) {
  if (!launch?.mcp || !userThread(params)) return params;
  return { ...params, config: { ...params.config, ...mcpConfig(launch.mcp) } };
}

// Codex ignores a config override when another client still subscribes to the loaded thread.
async function verifyMcp(mcp, threadId, call, method) {
  try {
    for (const [serverName, enabled] of Object.entries(mcp ?? {})) {
      const { data } = await call('mcpServerStatus/list', { threadId, serverName, detail: 'toolsAndAuthOnly' });
      const server = data?.find(entry => entry.name === serverName);
      if (!server) throw new Error(`MCP server ${serverName} is not configured`);
      if (!server.runtimeStatus) throw new Error(`Codex did not report a status for MCP server ${serverName}`);
      if ((server.runtimeStatus !== 'disabled') !== enabled) {
        const next = method === 'thread/resume' ? 'Close the other session that has it open, then resume again'
          : 'Codex did not apply the override to the new thread';
        throw new Error(`MCP server ${serverName} is still ${enabled ? 'disabled' : 'enabled'} in this thread. ${next}`);
      }
    }
  } catch (error) {
    // Do not keep the thread subscribed, so this client's own subscription cannot block a retry.
    await call('thread/unsubscribe', { threadId }).catch(() => {});
    throw error;
  }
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
  const stateDir = keyFile ? dirname(keyFile) : null;
  const ledgerDir = stateDir && join(stateDir, 'threads');
  const recordFatalWarning = createWarnings(options.env?.CODEX_PI_WARNINGS_FILE);
  let warningSeq = 0;
  const pending = options.shared?.pending ?? new Map();
  let resumeModel = options.explicitModel;
  const picker = new Map();
  const paths = new Map();
  const internal = new Map();
  const heldUpdates = new Map();
  const ownerId = randomUUID();
  const send = value => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value)); };
  const gemini = ledgerDir && options.gemini && geminiRouting({ shared: options.shared, writerGroup: options.writerGroup, backend: options.gemini, dir: ledgerDir, ownerId, call, send,
    url: options.captureUrl, token: options.env.CODEX_PI_BRIDGE_TOKEN, recover, enqueue });
  function enqueue(threadId, task) {
    const previous = pending.get(threadId);
    const next = previous ? previous.then(task, task) : task();
    pending.set(threadId, next);
    void next.finally(() => {
      if (pending.get(threadId) === next) {
        pending.delete(threadId);
        options.shared?.release(threadId);
      }
    });
    return next;
  }
  // A launch records its MCP switches on each thread it opens. A client without a launch, such as codex-phone,
  // then loads the thread with the same MCP servers, for example when it resumes the thread after a service restart.
  // Only the shared service passes MCP switches per launch. In direct mode, Codex gets them as its own flags.
  function savedMcp(threadId) {
    return options.shared && ledgerDir && validId(threadId) ? readState(ledgerDir, threadId).mcp : undefined;
  }
  function rememberMcp(threadId, mcp) {
    if (!options.shared || !ledgerDir || !options.launch) return;
    try {
      if (JSON.stringify(savedMcp(threadId)) !== JSON.stringify(mcp)) updateThreadState(ledgerDir, threadId, { mcp });
    } catch (error) {
      process.stderr.write('[codex-bridge] could not save MCP switches for ' + threadId + ': ' + sanitizeLogMessage(error) + '\n');
    }
  }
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
  async function recover(threadId) {
    if (syncInProgress(ledgerDir, threadId)) throw new Error('Gemini sync in progress for this thread');
    const state = readState(ledgerDir, threadId);
    if (!state.segments.some(segment => segment.pendingSync) && !state.terminal) return;
    const path = paths.get(threadId);
    if (!path) throw new Error('Resume this Codex thread before recovering Gemini sync');
    gemini?.own(threadId);
    await recoverTerminal({ dir: ledgerDir, threadId, path, ownerId, call, sharedServer: Boolean(options.shared), writerGroup: options.writerGroup });
  }
  const fail = (id, error) => send({ id, error: { code: Number.isInteger(error?.code) ? error.code : -32000, message: error?.message ?? String(error),
    ...(error?.data !== undefined && { data: error.data }) } });
  function logRejection(method, threadId, error) {
    const message = sanitizeLogMessage(error);
    try {
      const entry = JSON.stringify({
        at: new Date().toISOString(),
        method: method ?? null,
        threadId: validId(threadId) ? threadId : null,
        code: Number.isInteger(error?.code) ? error.code : -32000,
        message,
      }) + '\n';
      if (options.shared) {
        process.stderr.write(entry);
      } else if (stateDir) {
        const logPath = join(stateDir, 'bridge.log');
        try {
          if (statSync(logPath).size > 1_000_000) renameSync(logPath, logPath + '.old');
        } catch {}
        appendFileSync(logPath, entry, { mode: 0o600 });
      }
    } catch {}
    if (fatalOnError.has(method)) {
      recordFatalWarning(`${method}: ${message}`);
    }
  }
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
        // A config/read without a folder asks for the config outside any project. Leave it unchanged.
        if (options.launch?.cwd && (method === 'thread/start' && params?.cwd == null ||
            ['thread/start', 'config/read'].includes(method) && params?.cwd === '.')) {
          params = { ...params, cwd: options.launch.cwd };
          line = JSON.stringify({ ...message, params });
        }
        if (gemini && await gemini.handle(message)) return;
        if (method === 'initialize' && gemini) line = JSON.stringify({ ...message, params: { ...params,
          capabilities: { ...params.capabilities, experimentalApi: true } } });
        if (method === 'thread/start' || method === 'thread/resume') {
          const selection = method === 'thread/resume' && resumeModel && !params?.model && userThread(params ?? {}) ? { ...params, model: resumeModel } : params ?? {};
          const forwarded = gemini && selection.model?.startsWith('gemini/') ? { ...selection, model: null } : selection;
          const starting = method === 'thread/start' && userThread(forwarded);
          // The remote TUI supplies its local workspace-write default even on a full-access service.
          // A launcher lease records the options the user actually passed.
          const launch = starting && options.launch && options.fullAccessDefault
            ? { sandbox: options.launch.sandbox ?? 'danger-full-access',
                settings: { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never', ...options.launch.settings }, mcp: options.launch.mcp }
            : options.launch;
          const settings = userThread(forwarded) && launch?.settings;
          const active = method === 'thread/resume' && options.shared?.running.get(params.threadId);
          if (active) {
            const readFields = ['threadId', 'excludeTurns', 'initialTurnsPage', 'historyMode', 'persistExtendedHistory'];
            const override = ([key, value]) => value != null && !readFields.includes(key) && !(key === 'cwd' && value === active.cwd);
            if (launch?.mcp || settings?.approvalsReviewer || (settings?.sandboxPolicy && settings.sandboxPolicy.type !== active.sandbox?.type) ||
                (settings?.approvalPolicy && settings.approvalPolicy !== active.approvalPolicy) ||
                Object.entries(selection).some(override)) {
              throw new Error('Resume the active Gemini thread by ID without overrides');
            }
          }
          const defaults = starting && options.fullAccessDefault
            ? { ...(!forwarded.permissions && !forwarded.sandbox && { sandbox: 'danger-full-access' }), ...(!forwarded.approvalPolicy && { approvalPolicy: 'never' }) } : {};
          if (method === 'thread/resume' && params?.threadId) {
            holdThreadId = params.threadId;
            heldUpdates.set(holdThreadId, new Map());
          }
          const mcp = options.launch || method !== 'thread/resume' ? launch?.mcp : savedMcp(params?.threadId);
          const resumeParams = active ? (({ cwd: _ignored, ...rest }) => rest)(forwarded) : forwarded;
          const base = await call(method, starting ? launchParams({ ...forwarded, ...defaults }, launch) : mcpParams(resumeParams, { mcp }));
          openedId = base.thread.id;
          if (userThread(forwarded) && userThread(base.thread)) {
            if (options.launch) await verifyMcp(mcp, base.thread.id, call, method);
            // A launch that attaches to an active Gemini turn is read-only and must keep the turn's switches.
            if (!active) rememberMcp(base.thread.id, mcp);
          }
          if (method === 'thread/resume' && !holdThreadId) {
            holdThreadId = openedId;
            heldUpdates.set(holdThreadId, new Map());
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
          if (!options.shared && gemini?.isBusy(thread.id)) throw new Error('Finish the active Gemini turn before resuming');
          paths.set(thread.id, thread.path);
          if (!gemini?.isBusy(thread.id)) {
            await recover(thread.id);
            if (gemini && readState(ledgerDir, thread.id).goalRun) await gemini.reconcileGoalRun(thread.id, call);
          }
          let openSelection = selection;
          let activeGoalWarning;
          if (gemini && method === 'thread/resume' && !gemini.isBusy(thread.id) && userThread(base.thread)) {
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
          const result = gemini ? await gemini.opened(method, openSelection, base, userThread(forwarded) ? mcp : undefined) : base;
          if (socket.readyState !== socket.OPEN) return;
          if (method === 'thread/resume' && userThread(base.thread)) resumeModel = undefined;
          if (merged) {
            result.thread = { ...merged.thread, model: result.thread.model };
            Object.assign(result, { turnsBackwardsCursor: merged.turnsBackwardsCursor, itemsBackwardsCursor: merged.itemsBackwardsCursor });
            if (merged.initialTurnsPage) result.initialTurnsPage = merged.initialTurnsPage;
          }
          send({ id, result });
          if (holdThreadId) {
            const held = heldUpdates.get(holdThreadId)?.values() ?? [];
            heldUpdates.delete(holdThreadId);
            holdThreadId = undefined;
            for (const update of held) send(gemini ? gemini.notification(update) : update);
          }
          finishAttach?.(true); finishAttach = undefined;
          if (activeGoalWarning) send({ method: 'warning', params: { threadId: thread.id, message: activeGoalWarning } });
          return;
        }
        if (method === 'thread/list') picker.set(id, params ?? {});
        const timeline = timelineRequest(ledgerDir, method, params, call);
        if (timeline) { send({ id, result: await timeline }); return; }
        if (isMutatingMethod(method) && validId(params?.threadId) && !gemini?.isHelper?.(params.threadId)) {
          if (gemini?.isBusy(params.threadId)) throw new Error(activeTurnMessage);
          await recover(params.threadId);
          if (gemini && readState(ledgerDir, params.threadId).goalRun) await gemini.reconcileGoalRun(params.threadId, call);
          const state = readState(ledgerDir, params.threadId);
          if (state.selection || state.segments.length || state.terminal || state.goalRun) gemini?.own(params.threadId);
          if (method === 'thread/fork' || method === 'thread/revert') {
            if (method === 'thread/revert') {
              const base = await changeHistory(ledgerDir, method, params, call);
              send({ id, result: await revertedTimeline(ledgerDir, params.threadId, base, call) }); return;
            }
            // Codex cannot open a Gemini model. Keep an explicit non-Gemini model.
            const geminiModel = params.model?.startsWith('gemini/');
            const forwarded = gemini && geminiModel ? { ...params, model: null } : params;
            const base = await changeHistory(ledgerDir, method, launchParams(forwarded, options.launch), call, targetId => {
              openedId = targetId;
              holdThreadId = targetId;
              heldUpdates.set(holdThreadId, new Map());
            });
            if (socket.readyState !== socket.OPEN) return;
            openedId = base.thread.id;
            if (userThread(params)) verifyPermissions(options.launch?.settings, base);
            if (userThread(params) && userThread(base.thread)) {
              await verifyMcp(options.launch?.mcp, openedId, call, method);
              rememberMcp(openedId, options.launch?.mcp);
            }
            paths.set(openedId, base.thread.path);
            // Add the fork's Gemini turns to the reply, as thread/resume does. Read them before
            // gemini.opened takes the thread, so a failed read leaves no lock or subscription.
            const merged = await timelineRequest(ledgerDir, 'thread/read', { threadId: openedId, includeTurns: !params.excludeTurns },
              (name, args) => name === 'thread/read' ? { thread: base.thread } : call(name, args));
            if (socket.readyState !== socket.OPEN) return;
            const result = gemini ? await gemini.opened(method, params, base, userThread(params) ? options.launch?.mcp : undefined) : base;
            if (socket.readyState !== socket.OPEN) return;
            if (gemini && params.deferGoalContinuation && result.model?.startsWith('gemini/')) {
              const goal = await readOptionalGoal(call, openedId);
              if (goal?.status === 'active') {
                await call('thread/goal/set', { threadId: openedId, status: 'paused', origin: 'automatic' });
              }
            }
            if (merged) result.thread = { ...merged.thread, model: result.thread.model };
            send({ id, result });
            if (holdThreadId) {
              const held = heldUpdates.get(holdThreadId)?.values() ?? [];
              heldUpdates.delete(holdThreadId);
              holdThreadId = undefined;
              for (const update of held) send(gemini ? gemini.notification(update) : update);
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
      if (id !== undefined) fail(id, error);
      if (warnOnError.has(method) && validId(params?.threadId) && !gemini?.isHelper?.(params.threadId)) {
        send({ method: 'warning', params: { threadId: params.threadId, message: `[${++warningSeq}] ${method}: ${error?.message ?? String(error)}` } });
      }
      logRejection(method, params?.threadId, error);
    }
    finally {
      finishAttach?.(false);
      if (holdThreadId) heldUpdates.delete(holdThreadId);
      if (openedId) options.shared?.release(openedId);
      if (!options.shared) {
        if (validId(params?.threadId)) gemini?.releaseIfDetached(params.threadId);
        if (openedId && openedId !== params?.threadId) gemini?.releaseIfDetached(openedId);
      }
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
      void enqueue(key, () => dispatch(line, message));
    } catch { disconnect(); }
  });
  void (async () => {
    try {
      for await (const line of lines) {
        if (ledgerDir) {
          const message = JSON.parse(line);
          if (heldMethods.has(message.method) && heldUpdates.has(message.params?.threadId)) {
            heldUpdates.get(message.params.threadId).set(message.method, message);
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
          const listed = !message.method && picker.get(message.id);
          if (listed) picker.delete(message.id);
          if (listed && message.result?.data) {
            // Codex's rollout scan omits threads with no user message near the start of the file, but adds the
            // threads it finds to the index. After the scan, the index has both kinds.
            const page = listed.useStateDbOnly ? Promise.resolve(message.result) :
              call('thread/list', { ...listed, useStateDbOnly: true })
                .then(indexed => indexed.data.length ? indexed : message.result, () => message.result);
            void page.then(result => pickerPage(ledgerDir, result, call)).then(
              result => send({ ...message, result }),
              error => { fail(message.id, error); logRejection('thread/list', null, error); },
            );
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
