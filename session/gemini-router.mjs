import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { beginTurn, endTurn } from '../adapters/agy/events.mjs';
import { findModel, needsGeminiRefresh, refreshGemini, selectModel } from '../adapters/agy/models.mjs';
import { acpPrompt } from '../adapters/agy/prompt.mjs';
import { storeInlineImages } from '../image-data.mjs';
import { validId } from './ledger.mjs';
import { pendingSegment, prepareSyncThread, readState, threadName, updateThreadState } from './sync.mjs';
import { runGeminiTurn } from './gemini-turn.mjs';
import { accountUsageOffset, buildGoalPauseNote, buildGoalPrompt, classifyGoalEnd, isVerificationRequiredText, parseGoalMarkers, projectGoal, readOptionalGoal } from './gemini-goal.mjs';
import { askQuestion, answerQuestion } from './questions.mjs';
import { acquireWriter } from './writer.mjs';

const mutatingMethods = new Set([
  'turn/start', 'turn/steer', 'review/start',
  'thread/settings/update', 'turn/settings/update',
  'thread/shellCommand', 'thread/compact/start',
  'thread/fork', 'thread/revert', 'thread/inject_items',
  'thread/goal/set', 'thread/goal/clear',
]);
export const activeTurnMessage = 'Finish or interrupt the active Gemini turn first (press Esc)';
export function isMutatingMethod(method) {
  return mutatingMethods.has(method) || (Boolean(method?.startsWith('thread/queue/')) && method !== 'thread/queue/list');
}

const selected = params => params.collaborationMode?.settings?.model ?? params.model;
const isGemini = model => model?.startsWith('gemini/');
const effortOf = params => params.collaborationMode?.settings?.reasoning_effort ?? params.effort;
function createSteer(signal) {
  const ready = Promise.withResolvers();
  const reject = () => ready.reject(new Error('Active Gemini turn ended before steer could be queued'));
  ready.promise.catch(() => {});
  if (signal?.aborted) reject();
  else signal?.addEventListener('abort', reject, { once: true });
  return {
    queue: [],
    closed: false,
    notify: null,
    skillNames: ready.promise,
    resolveSkillNames: ready.resolve,
    rejectSkillNames: reject,
  };
}
function waitWithAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
const helper = params => params.ephemeral || (params.threadSource && params.threadSource !== 'user');
function settings(base, choice) {
  return { ...base, model: choice.model, effort: choice.effort,
    collaborationMode: { ...(base.collaborationMode ?? { mode: 'default' }), settings: { ...(base.collaborationMode?.settings ?? {}),
      model: choice.model, reasoning_effort: choice.effort } } };
}

export function geminiRouting({ backend, dir, ownerId, call, send, url, token, shared, writerGroup, recover,
  enqueue = (_threadId, task) => task() }) {
  const threads = shared?.threads ?? new Map(), running = shared?.running ?? new Map();
  const questions = shared?.questions ?? new Map(), attached = new Set();
  const activatingGoals = shared?.activatingGoals ?? new Set();
  const publish = shared?.publish ?? send;
  const helpers = new Map();
  const writers = shared?.writers ?? new Map();
  let closed = false;
  function own(threadId) {
    if (!writers.has(threadId)) writers.set(threadId, acquireWriter(dir, threadId));
  }
  function release(threadId) {
    writers.get(threadId)?.();
    writers.delete(threadId);
  }
  function releaseIfDetached(threadId) {
    if (shared || attached.has(threadId) || running.has(threadId) || activatingGoals.has(threadId)) return;
    release(threadId);
  }
  const defaultFile = join(dirname(dir), 'gemini-default.json');
  const reply = (id, result) => send({ id, result });
  const notify = (method, params) => publish({ method, params });
  function projectWaitingGoal(threadId, goal) {
    return goal && threads.get(threadId)?.nextGoal ? { ...goal, status: 'active' } : goal;
  }
  function dropNextGoal(threadId, thread) {
    const next = thread.nextGoal;
    if (!next) return;
    thread.nextGoal = null;
    if (!next.goal) return;
    const goal = projectGoal({ ...next.goal, status: 'paused' }, null, readState(dir, threadId).goalUsageOffset, Date.now());
    notify('thread/goal/updated', { threadId, turnId: null, goal });
  }
  function failNextGoal(threadId, thread, error) {
    if (!thread.nextGoal) return;
    dropNextGoal(threadId, thread);
    if (!closed) notify('warning', { threadId, message: 'Could not start the Gemini goal: ' + (error?.message ?? String(error)) });
  }
  // Return true if Codex started another turn, so the goal must wait again.
  async function startNextGoal(threadId, thread) {
    // Wait outside the thread queue, so other requests on this thread get their replies.
    try {
      while (thread.nextGoal && !closed && await codexTurnRunning(threadId)) {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    } catch (error) { failNextGoal(threadId, thread, error); }
    if (!thread.nextGoal) return false;
    // The TUI sends queued input after turn/completed. Let that turn run before the goal.
    await new Promise(resolve => setTimeout(resolve, 250));
    return enqueue(threadId, async () => {
      if (!thread.nextGoal || running.has(threadId) || activatingGoals.has(threadId)) return false;
      if (closed || threads.get(threadId) !== thread || !thread.choice) { dropNextGoal(threadId, thread); return false; }
      try {
        if (await codexTurnRunning(threadId)) return true;
        await recover?.(threadId);
        await reconcileGoalRun(threadId, call);
        const { goal: existing } = await call('thread/goal/get', { threadId });
        const { resume } = thread.nextGoal;
        await startGoalTurn(undefined, { threadId, status: 'active' }, thread, existing, resume);
        if (running.get(threadId)?.isGoal) thread.nextGoal = null;
        else dropNextGoal(threadId, thread);
      } catch (error) { failNextGoal(threadId, thread, error); }
      return false;
    });
  }
  // Keep one waiter for each thread. It reads thread.nextGoal, so it also picks up later edits.
  async function waitForNextGoal(threadId, thread) {
    if (!thread.nextGoal || thread.goalWaiting) return;
    thread.goalWaiting = true;
    try { while (await startNextGoal(threadId, thread)); }
    finally { thread.goalWaiting = false; }
  }
  function scheduleNextGoal(threadId, thread) {
    void waitForNextGoal(threadId, thread).catch(error => console.error('Could not start the Gemini goal: ' + error.message));
  }
  // The TUI cannot draw or read keys until this reply arrives, so do not wait for the running turn.
  async function saveNextGoal(id, params, thread, existing) {
    const { threadId } = params;
    const previous = thread.nextGoal;
    if (params.status === 'active' || (params.status == null && !existing)) {
      assertGoalCanStart(params, thread, existing);
      thread.nextGoal = { goal: existing, resume: params.objective == null && (previous?.resume ?? true) };
    } else if (params.status != null) thread.nextGoal = null;
    const next = thread.nextGoal;
    let saved;
    try {
      saved = await call('thread/goal/set', { ...params, status: next ? 'paused' : params.status, origin: 'automatic' });
    } catch (error) {
      if (thread.nextGoal === next) thread.nextGoal = previous;
      throw error;
    }
    if (next) next.goal = saved.goal;
    const goal = projectGoal(saved.goal, null, readState(dir, threadId).goalUsageOffset, Date.now());
    reply(id, { goal: projectWaitingGoal(threadId, goal) });
  }
  async function reconcileGoalRun(threadId, callFn = call) {
    let state = readState(dir, threadId);
    if (!state.goalRun) return false;
    own(threadId);
    state = readState(dir, threadId);
    if (!state.goalRun) return false;
    if (running.get(threadId)?.id === state.goalRun.turnId || activatingGoals.has(threadId)) return false;
    if (pendingSegment(dir, threadId) || state.terminal) return false;
    const codexGoal = await readOptionalGoal(callFn, threadId);
    state = readState(dir, threadId);
    const goalRun = state.goalRun;
    if (!goalRun || running.get(threadId)?.id === goalRun.turnId || activatingGoals.has(threadId) ||
        pendingSegment(dir, threadId) || state.terminal) return false;
    let display = null;
    let segmentIndex = -1;
    for (let i = state.segments.length - 1; i >= 0; i--) {
      const found = (state.segments[i].display ?? []).find(entry => entry.turnId === goalRun.turnId || entry.turn?.id === goalRun.turnId);
      if (found) { display = found; segmentIndex = i; break; }
    }
    const durationSeconds = Math.round((display?.turn?.durationMs ?? 0) / 1000);
    let status, dirtySegment;
    if (goalRun.pendingStatus != null) {
      status = goalRun.pendingStatus;
      if (status === 'complete') dirtySegment = false;
      else if (status === 'paused') {
        const endTurnStop = display?.stopReason === 'end_turn' || display?.stopReason === undefined;
        const last = endTurnStop && display?.turn?.status === 'completed' ? display.turn.items?.at(-1) : null;
        dirtySegment = !(last?.type === 'agentMessage' && !isVerificationRequiredText(last.text) && parseGoalMarkers(last.text).cancelled);
      } else dirtySegment = true;
    } else if (!display) {
      status = 'paused';
      dirtySegment = true;
    } else {
      const offsetTokens = codexGoal && state.goalUsageOffset?.createdAt === codexGoal.createdAt
        ? state.goalUsageOffset.tokensUsed : 0;
      const baseTokensUsed = (codexGoal?.tokensUsed ?? 0) + offsetTokens;
      const classified = classifyGoalEnd(display.turn, {
        stopReason: display.stopReason,
        liveTokens: goalRun.liveTokens ?? 0,
        baseTokensUsed,
        tokenBudget: codexGoal?.tokenBudget ?? null,
      });
      status = classified.status;
      dirtySegment = classified.dirtySegment;
    }
    const sameGoal = Boolean(codexGoal && (goalRun.codexCreatedAt === 0 || codexGoal.createdAt === goalRun.codexCreatedAt));
    const nextOffset = sameGoal
      ? accountUsageOffset(state.goalUsageOffset, codexGoal.createdAt, goalRun.turnId, goalRun.liveTokens ?? 0, durationSeconds)
      : state.goalUsageOffset ?? null;
    let nextSegments;
    if (!dirtySegment && segmentIndex >= 0 && state.segments[segmentIndex].goalDirty) {
      nextSegments = state.segments.map((seg, i) => {
        if (i !== segmentIndex) return seg;
        const { goalDirty: _dropped, ...rest } = seg;
        return rest;
      });
    }
    updateThreadState(dir, threadId, {
      goalRun: { ...goalRun, pendingStatus: status },
      goalUsageOffset: nextOffset,
      ...(nextSegments && { segments: nextSegments }),
    });
    if (codexGoal != null && codexGoal.createdAt === goalRun.codexCreatedAt && codexGoal.status === 'paused') {
      await callFn('thread/goal/set', { threadId, status, origin: 'automatic' });
    }
    updateThreadState(dir, threadId, { goalRun: null });
    return true;
  }
  async function lastCodexTurn(threadId, callFn = call) {
    try {
      const page = await callFn('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
      return page.data?.[0] ?? null;
    } catch (error) {
      if (/not materialized yet/i.test(error?.message ?? '')) return null;
      throw error;
    }
  }
  async function codexTurnRunning(threadId) {
    return (await lastCodexTurn(threadId))?.status === 'inProgress';
  }
  async function guardActiveCodexGoal(threadId, callFn = call) {
    const goal = await readOptionalGoal(callFn, threadId);
    if (goal?.status !== 'active') return;
    if ((await lastCodexTurn(threadId, callFn))?.status === 'inProgress') {
      throw new Error('Finish or pause the active Codex goal before switching to Gemini');
    }
    await callFn('thread/goal/set', { threadId, status: 'paused', origin: 'automatic' });
  }
  function defaultChoice() {
    try { return JSON.parse(readFileSync(defaultFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  function saveDefault(choice) {
    if (!choice) { rmSync(defaultFile, { force: true }); return; }
    const tmp = defaultFile + '.' + randomUUID();
    try { writeFileSync(tmp, JSON.stringify(choice), { mode: 0o600, flag: 'wx' }); renameSync(tmp, defaultFile); }
    finally { rmSync(tmp, { force: true }); }
  }
  function assertSharedPolicy({ sandbox, approvalPolicy, reviewer, permissions }) {
    if (!shared) return;
    if (reviewer && reviewer !== 'user' && approvalPolicy !== 'never') {
      throw new Error('Gemini cannot use automatic approval review');
    }
    if (sandbox?.type !== 'dangerFullAccess' || permissions || !['never', 'on-request'].includes(approvalPolicy)) {
      throw new Error('Gemini requires full filesystem access and a supported approval policy.');
    }
  }
  async function openSharedWriter(threadId, prepare) {
    if (!shared) return undefined;
    shared.starting.add(threadId);
    let writer;
    try {
      if (prepare) await prepare();
      writer = await shared.openWriter(threadId);
      if (shared.closing) throw new Error('Shared service is shutting down');
      return writer;
    } catch (error) {
      shared.starting.delete(threadId);
      writer?.close();
      shared.release(threadId);
      throw error;
    }
  }
  function failTurn(id, threadId, params, error) {
    const now = Date.now();
    const input = Array.isArray(params.input) ? params.input : [];
    const turn = beginTurn(randomUUID(), input, randomUUID(), now, params.clientUserMessageId ?? null);
    const failed = endTurn(turn, 'failed', error, now).turn;
    const emitLocal = (method, fields) => send({ method, params: { threadId, turnId: turn.id, ...fields } });
    reply(id, { turn: { ...turn, items: [] } });
    emitLocal('turn/started', { turn: { ...turn, items: [] } });
    const item = turn.items[0];
    emitLocal('item/started', { item, startedAtMs: item.startedAtMs });
    emitLocal('item/completed', { item, completedAtMs: item.completedAtMs });
    emitLocal('turn/completed', { turn: failed });
  }
  async function start(id, params, thread, model) {
    const threadId = params.threadId;
    const sandbox = params.sandboxPolicy ?? thread.settings.sandboxPolicy;
    const approvalPolicy = params.approvalPolicy ?? thread.settings.approvalPolicy;
    const reviewer = params.approvalsReviewer ?? thread.settings.approvalsReviewer;
    let choice, turn, writer;
    const requestedEffort = effortOf(params) ?? thread.choice?.effort;
    try {
      assertSharedPolicy({ sandbox, approvalPolicy, reviewer, permissions: params.permissions });
      try {
        choice = selectModel(backend.families, model, requestedEffort);
      } catch (error) {
        if (!needsGeminiRefresh(backend)) throw error;
        choice = { model, effort: requestedEffort ?? 'low' };
      }
      if (!thread.choice) await guardActiveCodexGoal(threadId, call);
      if (closed) return;
      turn = beginTurn(randomUUID(), storeInlineImages(dir, params.input), randomUUID(), Date.now(), params.clientUserMessageId ?? null);
      writer = await openSharedWriter(threadId, () =>
        prepareSyncThread({ path: thread.path, threadId, call }, threadName(turn.items[0].content.map(part => part.text).join(' '))));
      if (closed) {
        shared?.starting.delete(threadId);
        writer?.close();
        shared?.release(threadId);
        return;
      }
    } catch (error) {
      if (!closed) failTurn(id, threadId, params, error);
      return;
    }
    const emit = (method, fields) => notify(method, { threadId, ...(method !== 'warning' && { turnId: turn.id }), ...fields });
    const cwd = params.cwd ?? thread.settings.cwd;
    const controller = new AbortController();
    const active = { controller, id: turn.id, choice, sandbox, approvalPolicy, cwd, steer: createSteer(controller.signal) };
    running.set(threadId, active);
    shared?.starting.delete(threadId);
    reply(id, { turn: { ...turn, items: [] } });
    emit('turn/started', { turn: { ...turn, items: [] } });
    const item = turn.items[0];
    emit('item/started', { item, startedAtMs: item.startedAtMs });
    emit('item/completed', { item, completedAtMs: item.completedAtMs });
    active.done = (async () => {
      let finished;
      try {
        own(threadId);
        // Yield once so turn/start and turn/started flush before any synchronous binary checks in refreshGemini.
        await yieldImmediate(undefined, { signal: controller.signal });
        // Verify an updated agy inside the turn so turn/start replies immediately and Escape can cancel it.
        await waitWithAbort(refreshGemini(backend), controller.signal);
        controller.signal.throwIfAborted();
        const turnChoice = selectModel(backend.families, model, requestedEffort);
        active.choice = turnChoice;
        // A later refresh must not change the facts of a turn that already started.
        const turnBackend = { facts: backend.facts };
        const ctx = { threadId, dir, ownerId, sharedServer: Boolean(shared), writerGroup, call: writer?.call ?? call, path: thread.path, cwd, mcp: thread.mcp,
          approvalPolicy, bypass: approvalPolicy === 'never' && sandbox?.type === 'dangerFullAccess', url, token,
          reconcileGoalRun: () => reconcileGoalRun(threadId, writer?.call ?? call) };
        ({ turn: finished } = await runGeminiTurn(ctx, turnBackend, turnChoice, turn, controller.signal, emit,
          (...args) => askQuestion(questions, publish, threadId, turn.id, controller.signal, ...args), null, active.steer));
      } catch (error) {
        const aborted = controller.signal.aborted;
        finished = endTurn(turn, aborted ? 'interrupted' : 'failed', aborted ? null : error, Date.now()).turn;
      }
      finally { active.steer.closed = true; running.delete(threadId); controller.abort(); writer?.close(); shared?.release(threadId); }
      emit('turn/completed', { turn: finished });
      if (finished.status === 'interrupted') dropNextGoal(threadId, thread);
      else scheduleNextGoal(threadId, thread);
    })();
  }
  function assertGoalCanStart(params, thread, existing) {
    const sandbox = thread.settings.sandboxPolicy;
    const approvalPolicy = thread.settings.approvalPolicy;
    const reviewer = thread.settings.approvalsReviewer;
    if (!backend?.facts?.supportsGoal && !needsGeminiRefresh(backend)) {
      throw new Error('Installed Antigravity does not advertise /goal support');
    }
    if (approvalPolicy === 'never' && sandbox?.type !== 'dangerFullAccess') {
      throw new Error('Gemini /goal requires --yolo or on-request approvals');
    }
    assertSharedPolicy({ sandbox, approvalPolicy, reviewer });
    if (shared?.closing) throw new Error('Shared service is shutting down');
    if (!existing && !params.objective) {
      throw new Error('Goal objective is required');
    }
    const budget = params.tokenBudget === undefined ? existing?.tokenBudget : params.tokenBudget;
    const prior = projectGoal(existing, null, readState(dir, params.threadId).goalUsageOffset, Date.now());
    if (budget != null && (prior?.tokensUsed ?? 0) >= budget) {
      throw new Error('Gemini goal has reached its token budget. Increase or clear the budget before resuming.');
    }
  }
  async function startGoalTurn(id, params, thread, existing, resume = params.objective == null) {
    const threadId = params.threadId;
    const sandbox = thread.settings.sandboxPolicy;
    const approvalPolicy = thread.settings.approvalPolicy;
    assertGoalCanStart(params, thread, existing);
    let choice;
    try {
      choice = selectModel(backend.families, thread.choice.model, thread.choice.effort);
    } catch (error) {
      if (!needsGeminiRefresh(backend)) throw error;
      choice = { model: thread.choice.model, effort: thread.choice.effort ?? 'low' };
    }
    own(threadId);
    const objectiveForName = params.objective ?? existing.objective;
    if (thread.path) await prepareSyncThread({ path: thread.path, threadId, call }, threadName(objectiveForName));
    if (closed) {
      releaseIfDetached(threadId);
      shared?.release(threadId);
      return;
    }
    const writer = await openSharedWriter(threadId);
    if (closed) {
      shared?.starting.delete(threadId);
      writer?.close();
      releaseIfDetached(threadId);
      shared?.release(threadId);
      return;
    }
    const turnId = randomUUID();
    const now = Date.now();
    const goalCall = writer?.call ?? call;
    const initialGoalRun = {
      turnId,
      startedAt: now,
      liveTokens: 0,
      codexCreatedAt: existing?.createdAt ?? 0,
      pendingStatus: null,
    };
    activatingGoals.add(threadId);
    let started = false;
    try {
      updateThreadState(dir, threadId, { goalRun: initialGoalRun });
      const saved = await goalCall('thread/goal/set', {
        threadId,
        ...(params.objective != null && { objective: params.objective }),
        ...(params.tokenBudget !== undefined && { tokenBudget: params.tokenBudget }),
        status: 'paused',
        origin: 'automatic',
      });
      if (closed) {
        activatingGoals.delete(threadId);
        try {
          try { updateThreadState(dir, threadId, { goalRun: null }); } catch {}
          if (shared) {
            const state = readState(dir, threadId);
            const goal = projectGoal(saved.goal, null, state.goalUsageOffset, Date.now());
            notify('thread/goal/updated', { threadId, turnId: null, goal });
          }
        } finally {
          shared?.starting.delete(threadId);
          writer?.close();
          releaseIfDetached(threadId);
          shared?.release(threadId);
        }
        return;
      }
      const savedGoal = saved.goal;
      const goalRun = { ...initialGoalRun, codexCreatedAt: savedGoal.createdAt };
      const current = readState(dir, threadId);
      const keepOffset = current.goalUsageOffset?.createdAt === savedGoal.createdAt ? current.goalUsageOffset : null;
      updateThreadState(dir, threadId, {
        goalRun,
        ...(current.goalUsageOffset && !keepOffset ? { goalUsageOffset: null } : {}),
      });
      const projected = projectGoal(savedGoal, goalRun, keepOffset, now);
      const promptInfo = buildGoalPrompt(savedGoal.objective, { resume });
      const turn = beginTurn(turnId, [{ type: 'text', text: promptInfo.displayText }], randomUUID(), now);
      const baseTokensUsed = projected?.tokensUsed ?? 0;
      const baseTimeUsedSeconds = projected?.timeUsedSeconds ?? 0;
      const emit = (method, fields) => notify(method, { threadId, ...(method !== 'warning' && { turnId: turn.id }), ...fields });
      const cwd = thread.settings.cwd;
      const controller = new AbortController();
      const active = { controller, id: turn.id, turn, choice, sandbox, approvalPolicy, isGoal: true, cwd, steer: createSteer(controller.signal) };
      running.set(threadId, active);
      started = true;
      activatingGoals.delete(threadId);
      shared?.starting.delete(threadId);
      shared?.syncDetachTimer(threadId);
      if (id !== undefined) reply(id, { goal: projected });
      notify('thread/goal/updated', { threadId, turnId: null, goal: projected });
      emit('turn/started', { turn: { ...turn, items: [] } });
      const item = turn.items[0];
      emit('item/started', { item, startedAtMs: item.startedAtMs });
      emit('item/completed', { item, completedAtMs: item.completedAtMs });
      active.done = (async () => {
        let outcome;
        const ctx = {
          threadId, dir, ownerId, sharedServer: Boolean(shared), writerGroup,
          call: writer?.call ?? call, path: thread.path, cwd, mcp: thread.mcp,
          approvalPolicy, bypass: approvalPolicy === 'never' && sandbox?.type === 'dangerFullAccess', url, token,
        };
        try {
          own(threadId);
          await yieldImmediate(undefined, { signal: controller.signal });
          await waitWithAbort(refreshGemini(backend), controller.signal);
          controller.signal.throwIfAborted();
          if (!backend?.facts?.supportsGoal) {
            throw new Error('Installed Antigravity does not advertise /goal support');
          }
          const turnChoice = selectModel(backend.families, thread.choice.model, thread.choice.effort);
          active.choice = turnChoice;
          const turnBackend = { facts: backend.facts };
          outcome = await runGeminiTurn(
            ctx, turnBackend, turnChoice, turn, controller.signal, emit,
            (...args) => askQuestion(questions, publish, threadId, turn.id, controller.signal, ...args),
            {
              acpText: promptInfo.acpText,
              objective: savedGoal.objective,
              baseTokensUsed,
              tokenBudget: savedGoal.tokenBudget ?? null,
              abort: reason => controller.abort(reason),
            },
            active.steer,
          );
        } catch (error) {
          const aborted = controller.signal.aborted;
          outcome = {
            turn: endTurn(turn, aborted ? 'interrupted' : 'failed', aborted ? null : error, Date.now()).turn,
            stopReason: undefined,
            usage: null,
            liveTokens: readState(dir, threadId).goalRun?.liveTokens ?? 0,
            cancelReason: active.userInterrupted ? 'userInterrupt' : null,
            error: aborted ? null : error,
            syncFailed: false,
          };
        }
        const acpTurn = outcome.acpTurn ?? outcome.turn;
        const cancelReason = outcome.cancelReason ?? (
          active.userInterrupted && (!outcome.error || outcome.error === active.controller.signal.reason) && acpTurn?.status === 'interrupted'
            ? 'userInterrupt' : null
        );
        const classified = classifyGoalEnd(acpTurn, {
          stopReason: outcome.stopReason,
          usage: outcome.usage,
          liveTokens: outcome.liveTokens,
          baseTokensUsed,
          baseTimeUsedSeconds,
          tokenBudget: savedGoal.tokenBudget ?? null,
          cancelReason,
          error: outcome.error,
        });
        if (classified.warning) emit('warning', { message: classified.warning });
        try {
          if (!outcome.syncFailed) {
            const latest = readState(dir, threadId);
            const nextOffset = accountUsageOffset(
              latest.goalUsageOffset, savedGoal.createdAt, turn.id, classified.tokensDelta, classified.durationSeconds,
            );
            let nextSegments;
            if (!classified.dirtySegment) {
              const segIndex = latest.segments.findLastIndex(seg =>
                (seg.display ?? []).some(entry => entry.turnId === turn.id || entry.turn?.id === turn.id));
              if (segIndex >= 0 && latest.segments[segIndex].goalDirty) {
                nextSegments = latest.segments.map((seg, i) => {
                  if (i !== segIndex) return seg;
                  const { goalDirty: _dropped, ...rest } = seg;
                  return rest;
                });
              }
            }
            const pendingRun = latest.goalRun?.turnId === turn.id
              ? { ...latest.goalRun, pendingStatus: classified.status, liveTokens: classified.tokensDelta }
              : { ...goalRun, pendingStatus: classified.status, liveTokens: classified.tokensDelta };
            updateThreadState(dir, threadId, {
              goalRun: pendingRun,
              goalUsageOffset: nextOffset,
              ...(nextSegments && { segments: nextSegments }),
            });
            try {
              const updated = await ctx.call('thread/goal/set', {
                threadId,
                status: classified.status,
                origin: 'automatic',
              });
              updateThreadState(dir, threadId, { goalRun: null });
              const finalProjected = projectGoal(updated.goal, null, nextOffset, Date.now());
              notify('thread/goal/updated', { threadId, turnId: null, goal: finalProjected });
            } catch {
              const fallbackGoal = projectGoal({ ...savedGoal, status: classified.status }, null, nextOffset, Date.now());
              notify('thread/goal/updated', { threadId, turnId: null, goal: fallbackGoal });
            }
          } else {
            const latest = readState(dir, threadId);
            const pendingRun = latest.goalRun?.turnId === turn.id
              ? { ...latest.goalRun, pendingStatus: classified.status, liveTokens: classified.tokensDelta }
              : { ...goalRun, pendingStatus: classified.status, liveTokens: classified.tokensDelta };
            updateThreadState(dir, threadId, { goalRun: pendingRun });
            const fallbackGoal = projectGoal({ ...savedGoal, status: 'paused' }, null, latest.goalUsageOffset, Date.now());
            notify('thread/goal/updated', { threadId, turnId: null, goal: fallbackGoal });
          }
        } finally {
          active.steer.closed = true;
          running.delete(threadId);
          controller.abort();
          writer?.close();
          shared?.release(threadId);
        }
        emit('turn/completed', { turn: outcome.turn });
      })();
    } catch (error) {
      if (!started) {
        activatingGoals.delete(threadId);
        try { updateThreadState(dir, threadId, { goalRun: null }); } catch {}
        shared?.starting.delete(threadId);
        writer?.close();
        shared?.release(threadId);
      }
      throw error;
    }
  }

  async function injectPausedGoalNote(threadId) {
    const state = readState(dir, threadId);
    if (pendingSegment(dir, threadId) || state.terminal || state.goalRun) return null;
    const offset = state.goalUsageOffset;
    if (!offset?.createdAt || !offset.lastAccountedTurnId || state.goalNoteFor === offset.lastAccountedTurnId) return null;
    try {
      const goal = await readOptionalGoal(call, threadId);
      if (goal?.status === 'paused' && offset.createdAt === goal.createdAt) {
        await call('thread/inject_items', {
          threadId,
          items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: buildGoalPauseNote(goal, offset) }] }],
        });
        if (!(closed && !shared)) updateThreadState(dir, threadId, { goalNoteFor: offset.lastAccountedTurnId });
      }
      return null;
    } catch (error) {
      return 'Could not add the paused Gemini goal note for other models' + (error?.message ? ': ' + error.message : '.');
    }
  }

  async function opened(method, params, base, mcp) {
    if (closed) return base;
    if (helper(params) || helper(base.thread)) {
      helpers.set(base.thread.id, base.model);
      return base;
    }
    if (isGemini(params.model)) await findModel(backend, params.model);
    if (closed) return base;
    const threadId = base.thread.id;
    function subscribe() {
      attached.add(threadId);
      shared?.subscribe(threadId, send);
    }
    function result(choice, threadSettings) {
      if (!choice) return base;
      return { ...base, model: choice.model, reasoningEffort: choice.effort,
        collaborationMode: settings(threadSettings, choice).collaborationMode,
        thread: { ...base.thread, model: choice.model } };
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
    if (choice || saved || state.segments.length || state.terminal || state.goalRun || state.goalUsageOffset) own(threadId);
    if (choice || saved) updateThreadState(dir, threadId, { selection: choice });
    const opening = { path: base.thread.path, settings: threadSettings, choice, mcp };
    const current = threads.get(threadId);
    if (current?.nextGoal && current.choice?.model === choice?.model) {
      // Another client can open the thread while a goal waits for a Codex turn. Keep that goal.
      Object.assign(current, opening);
    } else {
      if (current) dropNextGoal(threadId, current);
      threads.set(threadId, opening);
    }
    const warning = !choice ? await injectPausedGoalNote(threadId) : null;
    if (closed) {
      shared?.release(threadId);
      return base;
    }
    subscribe();
    if (warning && !closed) notify('warning', { threadId, message: warning });
    return result(choice, threadSettings);
  }
  const steerEnded = (threadId, active) =>
    running.get(threadId) !== active || active.controller.signal.aborted || active.steer.closed;
  const sameEffort = (params, active) => effortOf(params) == null ||
    selectModel(backend.families, active.choice.model, effortOf(params)).effort === active.choice.effort;
  const sameTurnSettings = (params, active) =>
    (selected(params) ?? active.choice.model) === active.choice.model &&
    sameEffort(params, active) &&
    (params.cwd ?? active.cwd) === active.cwd &&
    (params.approvalPolicy ?? active.approvalPolicy) === active.approvalPolicy &&
    (params.sandboxPolicy?.type ?? active.sandbox?.type) === active.sandbox?.type;
  async function queueSteer(params, active) {
    if (!Array.isArray(params.input)) throw new Error('Gemini needs a prompt');
    const skillNames = await active.steer.skillNames;
    const stored = storeInlineImages(dir, params.input);
    const acpBlocks = await acpPrompt(stored, active.cwd, skillNames);
    if (backend.images === false && acpBlocks.some(block => block.type === 'image')) {
      throw new Error('This Antigravity version does not accept images');
    }
    if (steerEnded(params.threadId, active)) throw new Error('Active Gemini turn ended before steer could be queued');
    active.steer.queue.push({ input: stored, clientId: params.clientUserMessageId ?? null, acpBlocks });
    active.steer.notify?.();
  }
  // Return true only when this connection owns the reply.
  async function handle(message) {
    const { id, method } = message;
    const params = message.params ?? {};
    if (shared?.requests.has(id) && !attached.has(shared.requests.get(id).params.threadId)) return true;
    if (answerQuestion(questions, message)) return true;
    if (method === 'config/batchWrite') {
      const edit = params.edits?.find(edit => edit.keyPath === 'model');
      if (isGemini(edit?.value)) {
        const effort = params.edits.find(edit => edit.keyPath === 'model_reasoning_effort')?.value;
        const choice = await findModel(backend, edit.value, effort);
        const edits = params.edits.filter(edit => !['model','model_reasoning_effort'].includes(edit.keyPath));
        const result = edits.length ? await call(method, { ...params, edits }) :
          { status: 'ok', version: randomUUID(), filePath: defaultFile, overriddenMetadata: null };
        saveDefault(choice);
        reply(id, result); return true;
      }
      if (edit && defaultChoice()) { const result = await call(method, params); saveDefault(null); reply(id, result); return true; }
    }
    if (method === 'thread/goal/get' && validId(params.threadId) && !helpers.has(params.threadId)) {
      const result = await call(method, params);
      if (result?.goal) {
        const state = readState(dir, params.threadId);
        const liveRun = (running.get(params.threadId)?.isGoal || activatingGoals.has(params.threadId)) ? state.goalRun : null;
        reply(id, { ...result, goal: projectWaitingGoal(params.threadId, projectGoal(result.goal, liveRun, state.goalUsageOffset, Date.now())) });
      } else reply(id, result);
      return true;
    }
    const thread = attached.has(params.threadId) ? threads.get(params.threadId) : undefined;
    if (!thread && isGemini(selected(params)) && ['thread/settings/update','turn/start'].includes(method)) {
      const model = helpers.get(params.threadId);
      if (!model) throw new Error('Resume the Codex thread before selecting Gemini');
      const collaborationMode = params.collaborationMode && { ...params.collaborationMode, settings: { ...params.collaborationMode.settings, model } };
      reply(id, await call(method, { ...params, model, collaborationMode })); return true;
    }
    if (!thread && ['thread/goal/set', 'thread/goal/clear'].includes(method) && validId(params.threadId) && !helpers.has(params.threadId)) {
      const state = readState(dir, params.threadId);
      if (running.has(params.threadId) || activatingGoals.has(params.threadId) || threads.get(params.threadId)?.choice ||
          state.selection || state.goalRun || state.goalUsageOffset) {
        throw new Error('Resume the Codex thread before updating its goal');
      }
    }
    if (!thread) return false;
    const active = running.get(params.threadId);
    const activating = activatingGoals.has(params.threadId);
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
        attached.delete(params.threadId);
        release(params.threadId); threads.delete(params.threadId); reply(id, result); return true;
      } finally { thread.unsubscribing = false; }
    }
    if (method === 'thread/compact/start') {
      if (active?.isGoal || (shared && active) || activating) throw new Error(activeTurnMessage);
      let writer = active;
      while (writer && !thread.unsubscribing) {
        await writer.done;
        writer = running.get(params.threadId);
      }
      if (thread.unsubscribing || threads.get(params.threadId) !== thread) {
        throw new Error('Cannot compact an unsubscribed thread');
      }
      return false;
    }
    if (method === 'thread/goal/set') {
      if (active?.controller.signal.aborted) {
        await active.done;
        return handle(message);
      }
      if (active && !active.isGoal && (params.status !== 'paused' || thread.nextGoal)) {
        const { goal: existing } = await call('thread/goal/get', { threadId: params.threadId });
        if (running.get(params.threadId) !== active || active.controller.signal.aborted) return handle(message);
        await saveNextGoal(id, params, thread, existing);
        return true;
      }
      if (active) {
        if (active.isGoal && params.status === 'paused') {
          active.controller.abort();
          await active.done;
          const unrecovered = Boolean(pendingSegment(dir, params.threadId) || readState(dir, params.threadId).terminal);
          if (!unrecovered && readState(dir, params.threadId).goalRun) {
            await reconcileGoalRun(params.threadId, call);
          }
          if (params.objective != null || params.tokenBudget !== undefined) {
            if (unrecovered) {
              throw new Error('Gemini goal paused, but edits could not be saved until Gemini history sync recovers');
            }
            const updated = await call('thread/goal/set', {
              threadId: params.threadId,
              ...(params.objective != null && { objective: params.objective }),
              ...(params.tokenBudget !== undefined && { tokenBudget: params.tokenBudget }),
              status: 'paused',
              origin: 'automatic',
            });
            const latest = readState(dir, params.threadId);
            reply(id, { goal: projectGoal(updated.goal, null, latest.goalUsageOffset, Date.now()) });
            return true;
          }
          const { goal } = await call('thread/goal/get', { threadId: params.threadId });
          const latest = readState(dir, params.threadId);
          reply(id, { goal: projectGoal(goal, null, latest.goalUsageOffset, Date.now()) });
          return true;
        }
        throw new Error(activeTurnMessage);
      }
      if (activating) throw new Error(activeTurnMessage);
      await recover?.(params.threadId);
      await reconcileGoalRun(params.threadId, call);
      if (!thread.choice) {
        const result = await call(method, params);
        const latest = readState(dir, params.threadId);
        reply(id, result?.goal ? { ...result, goal: projectGoal(result.goal, null, latest.goalUsageOffset, Date.now()) } : result);
        return true;
      }
      const { goal: existing } = await call('thread/goal/get', { threadId: params.threadId });
      const startingGoal = params.status === 'active' || (params.status == null && !existing);
      // Codex can still be compacting when the TUI sends /goal resume.
      if (thread.nextGoal || (startingGoal && await codexTurnRunning(params.threadId))) {
        await saveNextGoal(id, params, thread, existing);
        scheduleNextGoal(params.threadId, thread);
        return true;
      }
      if (startingGoal) {
        await startGoalTurn(id, params, thread, existing);
        return true;
      }
      const result = await call(method, { ...params, origin: 'automatic' });
      const latest = readState(dir, params.threadId);
      reply(id, result?.goal ? { ...result, goal: projectGoal(result.goal, null, latest.goalUsageOffset, Date.now()) } : result);
      return true;
    }
    if (method === 'turn/interrupt' && !active && !activating) dropNextGoal(params.threadId, thread);
    if (active || activating) {
      if (active && method === 'turn/interrupt' && params.turnId === active.id) {
        if (!active.controller.signal.aborted) active.userInterrupted = true;
        active.controller.abort();
        reply(id, {});
        return true;
      }
      if (active && method === 'turn/steer') {
        try {
          if (!params.expectedTurnId) throw new Error('expectedTurnId must not be empty');
          if (params.expectedTurnId !== active.id) {
            throw new Error('expected active turn id `' + params.expectedTurnId + '` but found `' + active.id + '`');
          }
          if (steerEnded(params.threadId, active)) throw new Error('Active Gemini turn ended before steer could be queued');
          await queueSteer(params, active);
          reply(id, { turnId: active.id });
          return true;
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          err.code = -32600;
          throw err;
        }
      }
      if (method === 'turn/start' && isGemini(selected(params) ?? thread.choice?.model)) {
        // The TUI can send queued input before it learns that the bridge started a goal turn.
        if (active?.isGoal && sameTurnSettings(params, active)) {
          assertSharedPolicy({ sandbox: active.sandbox, approvalPolicy: active.approvalPolicy,
            reviewer: params.approvalsReviewer ?? thread.settings.approvalsReviewer, permissions: params.permissions });
          try { await queueSteer(params, active); }
          catch (error) {
            if (!steerEnded(params.threadId, active)) throw error;
            await active.done;
            return handle(message);
          }
          reply(id, { turn: { ...active.turn, items: [] } });
          return true;
        }
        throw new Error('A Gemini turn is already active');
      }
      const clearsNextGoal = method === 'thread/goal/clear' && active && !active.isGoal && thread.nextGoal;
      if (!clearsNextGoal && (isMutatingMethod(method) || (method === 'thread/resume' && !shared))) {
        throw new Error(activeTurnMessage);
      }
    }
    if (method === 'thread/goal/clear') {
      if (!active) {
        await recover?.(params.threadId);
        await reconcileGoalRun(params.threadId, call);
      }
      const result = await call(method, params);
      thread.nextGoal = null;
      const current = readState(dir, params.threadId);
      if (current.goalRun || current.goalUsageOffset || current.goalNoteFor) {
        own(params.threadId);
        updateThreadState(dir, params.threadId, { goalRun: null, goalUsageOffset: null, goalNoteFor: null });
      }
      reply(id, result);
      return true;
    }
    if (thread.choice && method === 'review/start') throw new Error('Select a Codex or Claude model for this command');
    if (method === 'thread/settings/update') {
      const model = selected(params) ?? thread.choice?.model;
      if (isGemini(model)) {
        const choice = await findModel(backend, model, effortOf(params) ?? thread.choice?.effort);
        if (!thread.choice) await guardActiveCodexGoal(params.threadId, call);
        own(params.threadId);
        const { threadId, model: ignored, effort, collaborationMode, serviceTier, ...other } = params;
        if (Object.keys(other).length) await call(method, { threadId, ...other });
        updateThreadState(dir, threadId, { selection: choice });
        if (thread.choice?.model !== choice.model) dropNextGoal(threadId, thread);
        thread.choice = choice;
        reply(id, {}); notify('thread/settings/updated', { threadId, threadSettings: settings(thread.settings, choice) });
        return true;
      }
      if (thread.choice) {
        await recover?.(params.threadId);
        await reconcileGoalRun(params.threadId, call);
        own(params.threadId);
        const previous = thread.choice;
        dropNextGoal(params.threadId, thread);
        thread.choice = null;
        let result;
        try { result = await call(method, params); }
        catch (error) { thread.choice = previous; throw error; }
        updateThreadState(dir, params.threadId, { selection: null });
        const warning = await injectPausedGoalNote(params.threadId);
        if (warning && !closed) notify('warning', { threadId: params.threadId, message: warning });
        reply(id, result); return true;
      }
    }
    if (method === 'turn/start' && isGemini(selected(params) ?? thread.choice?.model)) {
      await start(id, params, thread, selected(params) ?? thread.choice.model); return true;
    }
    return false;
  }
  function notification(message) {
    const threadId = message.params?.threadId;
    const thread = threads.get(threadId);
    if (thread && message.method === 'thread/settings/updated') {
      thread.settings = message.params.threadSettings;
      if (thread.choice) return { ...message, params: { ...message.params, threadSettings: settings(thread.settings, thread.choice) } };
    }
    if (message.method === 'thread/goal/updated' && message.params?.goal && validId(threadId)) {
      const state = readState(dir, threadId);
      const liveRun = (running.get(threadId)?.isGoal || activatingGoals.has(threadId)) ? state.goalRun : null;
      const projected = projectWaitingGoal(threadId, projectGoal(message.params.goal, liveRun, state.goalUsageOffset, Date.now()));
      if (projected !== message.params.goal) {
        return { ...message, params: { ...message.params, goal: projected } };
      }
    }
    return message;
  }
  function beginUnsubscribe(id) {
    if (shared || !attached.has(id)) return;
    const thread = threads.get(id);
    if (thread && running.has(id)) {
      thread.unsubscribing = true;
      running.get(id).controller.abort();
    }
  }
  return { handle, opened, notification, own, releaseIfDetached, reconcileGoalRun, beginUnsubscribe,
    isBusy: id => running.has(id) || activatingGoals.has(id),
    isHelper: id => helpers.has(id),
    async close() {
    closed = true;
    if (shared) { for (const id of attached) shared.detach(id, send); attached.clear(); return; }
    for (const { controller } of running.values()) controller.abort();
    await Promise.allSettled([...running.values()].map(turn => turn.done));
    for (const threadId of writers.keys()) release(threadId);
  } };
}
