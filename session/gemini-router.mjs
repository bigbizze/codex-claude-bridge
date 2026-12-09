import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { beginTurn, endTurn } from '../adapters/agy/events.mjs';
import { selectModel } from '../adapters/agy/models.mjs';
import { storeInlineImages } from '../image-data.mjs';
import { prepareSyncThread, readState, threadName, updateThreadState } from './sync.mjs';
import { runGeminiTurn } from './gemini-turn.mjs';
import { askQuestion, answerQuestion } from './questions.mjs';
import { acquireWriter } from './writer.mjs';

const selected = params => params.collaborationMode?.settings?.model ?? params.model;
const isGemini = model => model?.startsWith('gemini/');
const effortOf = params => params.collaborationMode?.settings?.reasoning_effort ?? params.effort;
// Gemini cannot take input during a turn. Codex queues a steer refused with this error and sends it
// as a new turn when the active turn ends. Any other error holds the message as unconfirmed and blocks the queue.
// Codex accepts only `review` and `compact` as the turn kind.
function notSteerable() {
  const message = 'Gemini cannot take input during a turn. The message will be sent when the turn ends.';
  return Object.assign(new Error(message), { code: -32600, data: { message,
    codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } }, additionalDetails: null, misalignment: null } });
}
const helper = params => params.ephemeral || (params.threadSource && params.threadSource !== 'user');
function settings(base, choice) {
  return { ...base, model: choice.model, modelProvider: 'antigravity', effort: choice.effort,
    collaborationMode: { ...(base.collaborationMode ?? { mode: 'default' }), settings: { ...(base.collaborationMode?.settings ?? {}),
      model: choice.model, reasoning_effort: choice.effort } } };
}

export function geminiRouting({ backend, dir, ownerId, call, send, url, token, shared, writerGroup }) {
  const threads = shared?.threads ?? new Map(), running = shared?.running ?? new Map();
  const questions = shared?.questions ?? new Map(), attached = new Set();
  const publish = shared?.publish ?? send;
  const helpers = new Map();
  // The last user thread this connection opened; config/read reports its current provider.
  let openedThread;
  const writers = shared?.writers ?? new Map();
  function own(threadId) {
    if (!writers.has(threadId)) writers.set(threadId, acquireWriter(dir, threadId));
  }
  function release(threadId) {
    writers.get(threadId)?.();
    writers.delete(threadId);
  }
  const defaultFile = join(dirname(dir), 'gemini-default.json');
  const reply = (id, result) => send({ id, result });
  const notify = (method, params) => publish({ method, params });
  function defaultChoice() {
    try { return JSON.parse(readFileSync(defaultFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  function saveDefault(choice) {
    if (!choice) { rmSync(defaultFile, { force: true }); return; }
    const tmp = defaultFile + '.' + randomUUID();
    try { writeFileSync(tmp, JSON.stringify(choice), { mode: 0o600, flag: 'wx' }); renameSync(tmp, defaultFile); }
    finally { rmSync(tmp, { force: true }); }
  }
  async function start(id, params, thread, model) {
    const threadId = params.threadId;
    if (running.has(threadId)) throw new Error('A Gemini turn is already active');
    const choice = selectModel(backend.families, model, effortOf(params) ?? thread.choice?.effort);
    const turn = beginTurn(randomUUID(), storeInlineImages(dir, params.input), randomUUID(), Date.now());
    let writer;
    const sandbox = params.sandboxPolicy ?? thread.settings.sandboxPolicy;
    const approvalPolicy = params.approvalPolicy ?? thread.settings.approvalPolicy;
    if (shared) {
      const reviewer = params.approvalsReviewer ?? thread.settings.approvalsReviewer;
      if (reviewer && reviewer !== 'user' && approvalPolicy !== 'never') {
        throw new Error('Gemini cannot use automatic approval review');
      }
      if (sandbox?.type !== 'dangerFullAccess' || params.permissions ||
          !['never', 'on-request'].includes(approvalPolicy)) {
        throw new Error('Gemini requires full filesystem access and a supported approval policy.');
      }
      shared.starting.add(threadId);
      try {
        await prepareSyncThread({ path: thread.path, threadId, call }, threadName(turn.items[0].content.map(part => part.text).join(' ')));
        writer = await shared.openWriter(threadId);
        if (shared.closing) throw new Error('Shared service is shutting down');
      } finally {
        shared.starting.delete(threadId);
        if (!writer || shared.closing) {
          writer?.close();
          shared.release(threadId);
        }
      }
    }
    const emit = (method, fields) => notify(method, { threadId, ...(method !== 'warning' && { turnId: turn.id }), ...fields });
    reply(id, { turn: { ...turn, items: [] } });
    emit('turn/started', { turn: { ...turn, items: [] } });
    const item = turn.items[0];
    emit('item/started', { item, startedAtMs: item.startedAtMs });
    emit('item/completed', { item, completedAtMs: item.completedAtMs });
    const controller = new AbortController();
    const active = { controller, id: turn.id, choice, sandbox, approvalPolicy };
    running.set(threadId, active);
    active.done = (async () => {
      let finished;
      try {
        own(threadId);
        const ctx = { threadId, dir, ownerId, sharedServer: Boolean(shared), writerGroup, call: writer?.call ?? call, path: thread.path, cwd: params.cwd ?? thread.settings.cwd,
          approvalPolicy, bypass: approvalPolicy === 'never' && sandbox?.type === 'dangerFullAccess', url, token };
        finished = await runGeminiTurn(ctx, backend, choice, turn, controller.signal, emit,
          (...args) => askQuestion(questions, publish, threadId, turn.id, controller.signal, ...args));
      } catch (error) { finished = endTurn(turn, 'failed', error, Date.now()).turn; }
      finally { running.delete(threadId); controller.abort(); writer?.close(); shared?.release(threadId); }
      emit('turn/completed', { turn: finished });
    })();
  }

  function opened(method, params, base) {
    if (helper(params) || helper(base.thread)) {
      // Title generation and prediction forks open alongside the user thread; other helpers replace it.
      if (!(method === 'thread/start' && params.ephemeral) && !params.experimentalPredictionMode) openedThread = undefined;
      helpers.set(base.thread.id, base.model);
      return base;
    }
    const threadId = base.thread.id;
    function subscribe() {
      attached.add(threadId);
      shared?.subscribe(threadId, send);
    }
    function result(choice, threadSettings) {
      openedThread = threadId;
      if (!choice) return base;
      return { ...base, model: choice.model, modelProvider: 'antigravity', reasoningEffort: choice.effort,
        collaborationMode: settings(threadSettings, choice).collaborationMode,
        thread: { ...base.thread, model: choice.model, modelProvider: 'antigravity' } };
    }
    if (running.has(threadId)) {
      const current = threads.get(threadId);
      subscribe();
      return result(running.get(threadId).choice, current.settings);
    }
    const state = readState(dir, threadId);
    const saved = state.selection;
    const preferred = defaultChoice();
    const requested = params.model;
    const persisted = saved ?? (method === 'thread/start' && !requested ? preferred : null);
    const available = persisted && backend.families.some(entry => entry.model === persisted.model);
    const choice = isGemini(requested) ? selectModel(backend.families, requested, effortOf(params) ??
      (requested === saved?.model ? saved.effort : requested === preferred?.model ? preferred.effort : undefined))
      : available && !requested
        ? selectModel(backend.families, persisted.model, persisted.effort) : !requested ? saved : null;
    const threadSettings = { ...base, thread: undefined, sandboxPolicy: base.sandbox, effort: base.reasoningEffort,
      environments: null, summary: null, collaborationMode: base.collaborationMode ?? { mode: 'default', settings: { model: base.model, reasoning_effort: base.reasoningEffort, developer_instructions: null } },
      personality: null };
    if (choice || saved || state.segments.length || state.terminal) own(threadId);
    if (choice || saved) updateThreadState(dir, threadId, { selection: choice });
    threads.set(threadId, { path: base.thread.path, settings: threadSettings, choice });
    subscribe();
    return result(choice, threadSettings);
  }
  // Return true only when this connection owns the reply.
  async function handle(message) {
    const { id, method } = message;
    const params = message.params ?? {};
    if (shared?.requests.has(id) && !attached.has(shared.requests.get(id).params.threadId)) return true;
    if (answerQuestion(questions, message)) return true;
    if (method === 'model/list' && params.modelProvider === 'antigravity') {
      reply(id, await call(method, { ...params, modelProvider: null })); return true;
    }
    // Codex 0.174 compares the server default provider (config/read without a cwd) with the
    // provider of a new or resumed thread, and drops the account details when they differ.
    if (method === 'config/read' && !params.cwd && attached.has(openedThread) && threads.get(openedThread)?.choice) {
      const result = await call(method, params);
      reply(id, result?.config ? { ...result, config: { ...result.config, model_provider: 'antigravity' } } : result);
      return true;
    }
    if (method === 'config/batchWrite') {
      const edit = params.edits?.find(edit => edit.keyPath === 'model');
      if (isGemini(edit?.value)) {
        const effort = params.edits.find(edit => edit.keyPath === 'model_reasoning_effort')?.value;
        const choice = selectModel(backend.families, edit.value, effort);
        const edits = params.edits.filter(edit => !['model','model_reasoning_effort'].includes(edit.keyPath));
        const result = edits.length ? await call(method, { ...params, edits }) :
          { status: 'ok', version: randomUUID(), filePath: defaultFile, overriddenMetadata: null };
        saveDefault(choice);
        reply(id, result); return true;
      }
      if (edit && defaultChoice()) { const result = await call(method, params); saveDefault(null); reply(id, result); return true; }
    }
    const thread = attached.has(params.threadId) ? threads.get(params.threadId) : undefined;
    if (!thread && isGemini(selected(params)) && ['thread/settings/update','turn/start'].includes(method)) {
      const model = helpers.get(params.threadId);
      if (!model) throw new Error('Resume the Codex thread before selecting Gemini');
      const collaborationMode = params.collaborationMode && { ...params.collaborationMode, settings: { ...params.collaborationMode.settings, model } };
      reply(id, await call(method, { ...params, model, collaborationMode })); return true;
    }
    if (!thread) return false;
    const active = running.get(params.threadId);
    if (method === 'thread/unsubscribe') {
      if (shared) {
        const result = await call(method, params);
        attached.delete(params.threadId);
        shared.detach(params.threadId, send);
        reply(id, result); return true;
      }
      thread.unsubscribing = true;
      try {
        if (active) { active.controller.abort(); await active.done; }
        const result = await call(method, params);
        release(params.threadId); threads.delete(params.threadId); reply(id, result); return true;
      } finally { thread.unsubscribing = false; }
    }
    if (method === 'thread/compact/start') {
      if (shared && active) throw new Error('Finish or interrupt the active Gemini turn before compacting');
      let writer = active;
      while (writer && !thread.unsubscribing) {
        await writer.done;
        writer = running.get(params.threadId);
      }
      if (thread.unsubscribing || threads.get(params.threadId) !== thread) {
        throw new Error('Cannot compact an unsubscribed thread');
      }
    }
    if (active) {
      if (method === 'turn/interrupt' && params.turnId === active.id) { active.controller.abort(); reply(id, {}); return true; }
      if (method === 'turn/steer') {
        // Check the precondition first, as Codex does, so a steer for an ended turn is not queued.
        if (!params.expectedTurnId) throw Object.assign(new Error('expectedTurnId must not be empty'), { code: -32600 });
        if (params.expectedTurnId !== active.id) {
          throw Object.assign(new Error('expected active turn id `' + params.expectedTurnId + '` but found `' + active.id + '`'), { code: -32600 });
        }
        throw notSteerable();
      }
      if (['thread/settings/update', 'turn/settings/update', 'thread/shellCommand', 'thread/fork', 'thread/revert', 'thread/inject_items', 'review/start', 'thread/goal/set', 'thread/goal/clear'].includes(method) || method === 'thread/resume' && !shared ||
          method?.startsWith('thread/queue/') || method === 'turn/start' && !isGemini(selected(params) ?? thread.choice?.model)) {
        throw new Error('Finish or interrupt the active Gemini turn first');
      }
    }
    if (thread.choice && method === 'review/start') throw new Error('Select a Codex or Claude model for this command');
    if (method === 'thread/settings/update') {
      const model = selected(params) ?? thread.choice?.model;
      if (isGemini(model)) {
        own(params.threadId);
        const choice = selectModel(backend.families, model, effortOf(params) ?? thread.choice?.effort);
        const { threadId, model: ignored, effort, collaborationMode, serviceTier, ...other } = params;
        if (Object.keys(other).length) await call(method, { threadId, ...other });
        updateThreadState(dir, threadId, { selection: choice });
        thread.choice = choice;
        reply(id, {}); notify('thread/settings/updated', { threadId, threadSettings: settings(thread.settings, choice) });
        return true;
      }
      if (thread.choice) {
        own(params.threadId);
        const previous = thread.choice;
        thread.choice = null;
        let result;
        try { result = await call(method, params); }
        catch (error) { thread.choice = previous; throw error; }
        updateThreadState(dir, params.threadId, { selection: null });
        reply(id, result); return true;
      }
    }
    if (method === 'turn/start' && isGemini(selected(params) ?? thread.choice?.model)) {
      await start(id, params, thread, selected(params) ?? thread.choice.model); return true;
    }
    return false;
  }
  function notification(message) {
    const thread = threads.get(message.params?.threadId);
    if (thread && message.method === 'thread/settings/updated') {
      thread.settings = message.params.threadSettings;
      if (thread.choice) return { ...message, params: { ...message.params, threadSettings: settings(thread.settings, thread.choice) } };
    }
    return message;
  }
  function beginUnsubscribe(id) {
    if (shared) return;
    const thread = threads.get(id);
    if (thread && running.has(id)) {
      thread.unsubscribing = true;
      running.get(id).controller.abort();
    }
  }
  return { handle, opened, notification, own, beginUnsubscribe, isRunning: id => running.has(id), async close() {
    if (shared) { for (const id of attached) shared.detach(id, send); attached.clear(); return; }
    for (const { controller } of running.values()) controller.abort();
    await Promise.allSettled([...running.values()].map(turn => turn.done));
    for (const threadId of writers.keys()) release(threadId);
  } };
}
