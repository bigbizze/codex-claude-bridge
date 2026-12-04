import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { beginTurn, endTurn } from '../adapters/agy/events.mjs';
import { selectModel } from '../adapters/agy/models.mjs';
import { readState, updateThreadState } from './sync.mjs';
import { runGeminiTurn } from './gemini-turn.mjs';
import { askQuestion, answerQuestion } from './questions.mjs';
import { acquireWriter } from './writer.mjs';

const selected = params => params.collaborationMode?.settings?.model ?? params.model;
const isGemini = model => model?.startsWith('gemini/');
const effortOf = params => params.collaborationMode?.settings?.reasoning_effort ?? params.effort;
const helper = params => params.ephemeral || (params.threadSource && params.threadSource !== 'user');
function settings(base, choice) {
  return { ...base, model: choice.model, modelProvider: 'antigravity', effort: choice.effort,
    collaborationMode: { ...(base.collaborationMode ?? { mode: 'default' }), settings: { ...(base.collaborationMode?.settings ?? {}),
      model: choice.model, reasoning_effort: choice.effort } } };
}

export function geminiRouting({ backend, dir, ownerId, call, send, url, token, explicitModel }) {
  const threads = new Map(), running = new Map(), questions = new Map();
  const helpers = new Map();
  const writers = new Map();
  function own(threadId) {
    if (!writers.has(threadId)) writers.set(threadId, acquireWriter(dir, threadId));
  }
  function release(threadId) {
    writers.get(threadId)?.();
    writers.delete(threadId);
  }
  const defaultFile = join(dirname(dir), 'gemini-default.json');
  const reply = (id, result) => send({ id, result });
  const notify = (method, params) => send({ method, params });
  function defaultChoice() {
    try { return JSON.parse(readFileSync(defaultFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  function saveDefault(choice) {
    if (!choice) { rmSync(defaultFile, { force: true }); return; }
    const tmp = defaultFile + '.' + randomUUID();
    try { writeFileSync(tmp, JSON.stringify(choice), { mode: 0o600, flag: 'wx' }); renameSync(tmp, defaultFile); }
    finally { rmSync(tmp, { force: true }); }
  }
  function start(id, params, thread, model) {
    const threadId = params.threadId;
    const turn = beginTurn(randomUUID(), params.input, randomUUID(), Date.now());
    const emit = (method, fields) => notify(method, { threadId, ...(method !== 'warning' && { turnId: turn.id }), ...fields });
    reply(id, { turn: { ...turn, items: [] } });
    emit('turn/started', { turn: { ...turn, items: [] } });
    const item = turn.items[0];
    emit('item/started', { item, startedAtMs: item.startedAtMs });
    emit('item/completed', { item, completedAtMs: item.completedAtMs });
    if (running.has(threadId)) {
      emit('turn/completed', { turn: endTurn(turn, 'failed', new Error('A Gemini turn is already active'), Date.now()).turn });
      return;
    }
    const controller = new AbortController();
    const active = { controller, id: turn.id };
    running.set(threadId, active);
    active.done = (async () => {
      let finished;
      try {
        own(threadId);
        const choice = selectModel(backend.families, model, effortOf(params) ?? thread.choice?.effort);
        const ctx = { threadId, dir, ownerId, call, path: thread.path, cwd: params.cwd ?? thread.settings.cwd,
          approvalPolicy: params.approvalPolicy ?? thread.settings.approvalPolicy, url, token };
        finished = await runGeminiTurn(ctx, backend, choice, turn, controller.signal, emit,
          (...args) => askQuestion(questions, send, threadId, turn.id, controller.signal, ...args));
      } catch (error) { finished = endTurn(turn, 'failed', error, Date.now()).turn; }
      finally { running.delete(threadId); controller.abort(); }
      emit('turn/completed', { turn: finished });
    })();
  }

  function opened(method, params, base) {
    if (helper(params) || helper(base.thread)) {
      helpers.set(base.thread.id, base.model);
      return base;
    }
    const threadId = base.thread.id;
    const state = readState(dir, threadId);
    const saved = state.selection;
    const preferred = defaultChoice();
    const requested = params.model ?? (method === 'thread/resume' ? explicitModel : null);
    const persisted = saved ?? (method === 'thread/start' && !requested ? preferred : null);
    const available = persisted && backend.families.some(entry => entry.model === persisted.model);
    const choice = isGemini(requested) ? selectModel(backend.families, requested, effortOf(params) ??
      (requested === saved?.model ? saved.effort : requested === preferred?.model ? preferred.effort : undefined))
      : available && !requested
        ? selectModel(backend.families, persisted.model, persisted.effort) : null;
    const threadSettings = { ...base, thread: undefined, sandboxPolicy: base.sandbox, effort: base.reasoningEffort,
      environments: null, summary: null, collaborationMode: base.collaborationMode ?? { mode: 'default', settings: { model: base.model, reasoning_effort: base.reasoningEffort, developer_instructions: null } },
      personality: null };
    if (choice || saved || state.segments.length || state.terminal) own(threadId);
    if (choice || saved) updateThreadState(dir, threadId, { selection: choice });
    threads.set(threadId, { path: base.thread.path, settings: threadSettings, choice });
    if (!choice) return base;
    return { ...base, model: choice.model, modelProvider: 'antigravity', reasoningEffort: choice.effort,
      thread: { ...base.thread, model: choice.model, modelProvider: 'antigravity' } };
  }
  // Return true only when this connection owns the reply.
  async function handle(message) {
    const { id, method } = message;
    const params = message.params ?? {};
    if (answerQuestion(questions, message)) return true;
    if (method === 'model/list' && params.modelProvider === 'antigravity') {
      reply(id, await call(method, { ...params, modelProvider: null })); return true;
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
    const thread = threads.get(params.threadId);
    if (!thread && isGemini(selected(params)) && ['thread/settings/update','turn/start'].includes(method)) {
      const model = helpers.get(params.threadId);
      if (!model) throw new Error('Resume the Codex thread before selecting Gemini');
      const collaborationMode = params.collaborationMode && { ...params.collaborationMode, settings: { ...params.collaborationMode.settings, model } };
      reply(id, await call(method, { ...params, model, collaborationMode })); return true;
    }
    if (!thread) return false;
    const active = running.get(params.threadId);
    if (method === 'thread/unsubscribe') {
      thread.unsubscribing = true;
      try {
        if (active) { active.controller.abort(); await active.done; }
        const result = await call(method, params);
        release(params.threadId); threads.delete(params.threadId); reply(id, result); return true;
      } finally { thread.unsubscribing = false; }
    }
    if (method === 'thread/compact/start') {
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
      if (['thread/settings/update', 'thread/shellCommand', 'thread/fork', 'thread/revert', 'thread/inject_items', 'review/start', 'thread/resume'].includes(method) ||
          method === 'turn/steer' || method?.startsWith('thread/queue/') || method === 'turn/start' && !isGemini(selected(params) ?? thread.choice?.model)) {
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
      start(id, params, thread, selected(params) ?? thread.choice.model); return true;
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
    const thread = threads.get(id);
    if (thread && running.has(id)) {
      thread.unsubscribing = true;
      running.get(id).controller.abort();
    }
  }
  return { handle, opened, notification, own, beginUnsubscribe, isRunning: id => running.has(id), async close() {
    for (const { controller } of running.values()) controller.abort();
    await Promise.allSettled([...running.values()].map(turn => turn.done));
    for (const threadId of writers.keys()) release(threadId);
  } };
}
