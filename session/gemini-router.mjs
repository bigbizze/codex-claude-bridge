import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { beginTurn, endTurn } from '../adapters/agy/events.mjs';
import { refreshGemini, selectModel } from '../adapters/agy/models.mjs';
import { storeInlineImages } from '../image-data.mjs';
import { validId } from './ledger.mjs';
import { pendingSegment, prepareSyncThread, readState, syncInProgress, threadName, updateThreadState } from './sync.mjs';
import { recoverTerminal, runGeminiTurn } from './gemini-turn.mjs';
import { accountUsageOffset, buildGoalPrompt, classifyGoalEnd, isVerificationRequiredText, parseGoalMarkers, projectGoal, readOptionalGoal } from './gemini-goal.mjs';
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

export function geminiRouting({ backend, dir, ownerId, call, send, url, token, shared, writerGroup, recover }) {
  const threads = shared?.threads ?? new Map(), running = shared?.running ?? new Map();
  const questions = shared?.questions ?? new Map(), attached = new Set();
  const activatingGoals = shared?.activatingGoals ?? new Set();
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
  function rejectGoal(threadId, message) {
    notify('warning', { threadId, message });
    throw Object.assign(new Error(message), { warned: true });
  }
  async function ensureRecovered(threadId, callFn = call) {
    if (syncInProgress(dir, threadId)) throw new Error('Gemini sync in progress for this thread');
    const state = readState(dir, threadId);
    if (pendingSegment(dir, threadId) || state.terminal) {
      if (recover) await recover(threadId);
      else {
        const thread = threads.get(threadId);
        if (!thread?.path) throw new Error('Resume this Codex thread before recovering Gemini sync');
        own(threadId);
        await recoverTerminal({ dir, threadId, path: thread.path, ownerId, call: callFn, sharedServer: Boolean(shared), writerGroup });
      }
    }
  }
  async function ensureGoalRecovered(threadId, callFn = call) {
    try {
      await ensureRecovered(threadId, callFn);
    } catch (error) {
      const message = error.message.startsWith('Gemini sync in progress')
        ? error.message
        : `Gemini history recovery failed: ${error.message}`;
      notify('warning', { threadId, message });
      throw Object.assign(new Error(message, { cause: error }), { code: error.code, data: error.data, warned: true });
    }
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
  async function guardActiveCodexGoal(threadId, callFn = call) {
    const goal = await readOptionalGoal(callFn, threadId);
    if (goal?.status !== 'active') return;
    if ((await lastCodexTurn(threadId, callFn))?.status === 'inProgress') {
      rejectGoal(threadId, 'Finish or pause the active Codex goal before switching to Gemini');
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
  async function start(id, params, thread, model) {
    const threadId = params.threadId;
    if (running.has(threadId)) throw new Error('A Gemini turn is already active');
    await refreshGemini(backend);
    const choice = selectModel(backend.families, model, effortOf(params) ?? thread.choice?.effort);
    // A later refresh must not change the facts of a turn that already started.
    const turnBackend = { facts: backend.facts };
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
    }
    if (!thread.choice) await guardActiveCodexGoal(threadId, call);
    const turn = beginTurn(randomUUID(), storeInlineImages(dir, params.input), randomUUID(), Date.now());
    let writer;
    if (shared) {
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
          approvalPolicy, bypass: approvalPolicy === 'never' && sandbox?.type === 'dangerFullAccess', url, token,
          reconcileGoalRun: () => reconcileGoalRun(threadId, writer?.call ?? call) };
        ({ turn: finished } = await runGeminiTurn(ctx, turnBackend, choice, turn, controller.signal, emit,
          (...args) => askQuestion(questions, publish, threadId, turn.id, controller.signal, ...args)));
      } catch (error) { finished = endTurn(turn, 'failed', error, Date.now()).turn; }
      finally { running.delete(threadId); controller.abort(); writer?.close(); shared?.release(threadId); }
      emit('turn/completed', { turn: finished });
    })();
  }
  async function startGoalTurn(id, params, thread, existing) {
    const threadId = params.threadId;
    try { await refreshGemini(backend); }
    catch (error) { rejectGoal(threadId, error.message); }
    if (!backend?.facts?.supportsGoal) {
      rejectGoal(threadId, 'Installed Antigravity does not advertise /goal support');
    }
    let choice;
    try { choice = selectModel(backend.families, thread.choice.model, thread.choice.effort); }
    catch (error) { rejectGoal(threadId, error.message); }
    const turnBackend = { facts: backend.facts };
    const sandbox = thread.settings.sandboxPolicy;
    const approvalPolicy = thread.settings.approvalPolicy;
    if (approvalPolicy === 'never' && sandbox?.type !== 'dangerFullAccess') {
      rejectGoal(threadId, 'Gemini /goal requires --yolo or on-request approvals');
    }
    if (shared) {
      const reviewer = thread.settings.approvalsReviewer;
      if (reviewer && reviewer !== 'user' && approvalPolicy !== 'never') {
        rejectGoal(threadId, 'Gemini cannot use automatic approval review');
      }
      if (sandbox?.type !== 'dangerFullAccess' || !['never', 'on-request'].includes(approvalPolicy)) {
        rejectGoal(threadId, 'Gemini requires full filesystem access and a supported approval policy.');
      }
      if (shared.closing) rejectGoal(threadId, 'Shared service is shutting down');
    }
    if ((await lastCodexTurn(threadId, call))?.status === 'inProgress') {
      rejectGoal(threadId, 'Wait for the Codex turn to finish.');
    }
    if (!existing && !params.objective) {
      rejectGoal(threadId, 'Goal objective is required');
    }
    const budget = params.tokenBudget === undefined ? existing?.tokenBudget : params.tokenBudget;
    const prior = projectGoal(existing, null, readState(dir, threadId).goalUsageOffset, Date.now());
    if (budget != null && (prior?.tokensUsed ?? 0) >= budget) {
      rejectGoal(threadId, 'Gemini goal has reached its token budget. Increase or clear the budget before resuming.');
    }
    own(threadId);
    const objectiveForName = params.objective ?? existing.objective;
    if (thread.path) await prepareSyncThread({ path: thread.path, threadId, call }, threadName(objectiveForName));
    let writer;
    if (shared) {
      shared.starting.add(threadId);
      try {
        writer = await shared.openWriter(threadId);
        if (shared.closing) throw new Error('Shared service is shutting down');
      } catch (error) {
        shared.starting.delete(threadId);
        writer?.close();
        shared.release(threadId);
        rejectGoal(threadId, error.message);
      }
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
      const savedGoal = saved.goal;
      const goalRun = { ...initialGoalRun, codexCreatedAt: savedGoal.createdAt };
      const current = readState(dir, threadId);
      const keepOffset = current.goalUsageOffset?.createdAt === savedGoal.createdAt ? current.goalUsageOffset : null;
      updateThreadState(dir, threadId, {
        goalRun,
        ...(current.goalUsageOffset && !keepOffset ? { goalUsageOffset: null } : {}),
      });
      const projected = projectGoal(savedGoal, goalRun, keepOffset, now);
      const promptInfo = buildGoalPrompt(savedGoal.objective, { resume: params.objective == null });
      const turn = beginTurn(turnId, [{ type: 'text', text: promptInfo.displayText }], randomUUID(), now);
      const baseTokensUsed = (savedGoal.tokensUsed ?? 0) + (keepOffset?.tokensUsed ?? 0);
      const emit = (method, fields) => notify(method, { threadId, ...(method !== 'warning' && { turnId: turn.id }), ...fields });
      const controller = new AbortController();
      const active = { controller, id: turn.id, choice, sandbox, approvalPolicy, isGoal: true };
      running.set(threadId, active);
      started = true;
      activatingGoals.delete(threadId);
      shared?.starting.delete(threadId);
      shared?.syncDetachTimer(threadId);
      reply(id, { goal: projected });
      notify('thread/goal/updated', { threadId, turnId: null, goal: projected });
      emit('turn/started', { turn: { ...turn, items: [] } });
      const item = turn.items[0];
      emit('item/started', { item, startedAtMs: item.startedAtMs });
      emit('item/completed', { item, completedAtMs: item.completedAtMs });
      active.done = (async () => {
        let outcome;
        const ctx = {
          threadId, dir, ownerId, sharedServer: Boolean(shared), writerGroup,
          call: writer?.call ?? call, path: thread.path, cwd: thread.settings.cwd,
          approvalPolicy, bypass: approvalPolicy === 'never' && sandbox?.type === 'dangerFullAccess', url, token,
        };
        try {
          own(threadId);
          outcome = await runGeminiTurn(
            ctx, turnBackend, choice, turn, controller.signal, emit,
            (...args) => askQuestion(questions, publish, threadId, turn.id, controller.signal, ...args),
            {
              acpText: promptInfo.acpText,
              objective: savedGoal.objective,
              baseTokensUsed,
              tokenBudget: savedGoal.tokenBudget ?? null,
              abort: reason => controller.abort(reason),
            },
          );
        } catch (error) {
          outcome = {
            turn: endTurn(turn, 'failed', error, Date.now()).turn,
            stopReason: undefined,
            usage: null,
            liveTokens: readState(dir, threadId).goalRun?.liveTokens ?? 0,
            cancelReason: null,
            error,
            syncFailed: false,
          };
        }
        const classified = classifyGoalEnd(outcome.acpTurn ?? outcome.turn, {
          stopReason: outcome.stopReason,
          usage: outcome.usage,
          liveTokens: outcome.liveTokens,
          baseTokensUsed,
          tokenBudget: savedGoal.tokenBudget ?? null,
          cancelReason: outcome.cancelReason,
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
    if (choice || saved || state.segments.length || state.terminal || state.goalRun) own(threadId);
    if (choice || saved) updateThreadState(dir, threadId, { selection: choice });
    threads.set(threadId, { path: base.thread.path, settings: threadSettings, choice });
    subscribe();
    return result(choice, threadSettings);
  }
  // Return true only when this connection owns the reply.
  // The TUI reports a failed goal request without its reason, so show the reason as a warning.
  async function handle(message) {
    if (!['thread/goal/set', 'thread/goal/clear'].includes(message.method)) return route(message);
    try { return await route(message); }
    catch (error) {
      const threadId = message.params?.threadId;
      if (!error.warned && validId(threadId)) notify('warning', { threadId, message: 'Goal update failed: ' + error.message });
      throw error;
    }
  }
  async function route(message) {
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
    if (method === 'thread/goal/get' && validId(params.threadId) && !helpers.has(params.threadId)) {
      const result = await call(method, params);
      if (result?.goal) {
        const state = readState(dir, params.threadId);
        const liveRun = (running.get(params.threadId)?.isGoal || activatingGoals.has(params.threadId)) ? state.goalRun : null;
        reply(id, { ...result, goal: projectGoal(result.goal, liveRun, state.goalUsageOffset, Date.now()) });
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
        rejectGoal(params.threadId, 'Resume the Codex thread before updating its goal');
      }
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
      if (active?.isGoal) throw new Error('Finish or interrupt the active Gemini turn first');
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
    if (method === 'thread/goal/set') {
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
              rejectGoal(params.threadId, 'Gemini goal paused, but edits could not be saved until Gemini history sync recovers');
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
        rejectGoal(params.threadId, 'Finish or interrupt the active Gemini turn first');
      }
      await ensureGoalRecovered(params.threadId, call);
      await reconcileGoalRun(params.threadId, call);
      if (!thread.choice) {
        const result = await call(method, params);
        const latest = readState(dir, params.threadId);
        reply(id, result?.goal ? { ...result, goal: projectGoal(result.goal, null, latest.goalUsageOffset, Date.now()) } : result);
        return true;
      }
      const { goal: existing } = await call('thread/goal/get', { threadId: params.threadId });
      const activating = params.status === 'active' || (params.status == null && !existing);
      if (activating) {
        await startGoalTurn(id, params, thread, existing);
        return true;
      }
      const result = await call(method, { ...params, origin: 'automatic' });
      const latest = readState(dir, params.threadId);
      reply(id, result?.goal ? { ...result, goal: projectGoal(result.goal, null, latest.goalUsageOffset, Date.now()) } : result);
      return true;
    }
    if (method === 'thread/goal/clear') {
      if (active) rejectGoal(params.threadId, 'Finish or interrupt the active Gemini turn first');
      await ensureGoalRecovered(params.threadId, call);
      await reconcileGoalRun(params.threadId, call);
      const result = await call(method, params);
      const current = readState(dir, params.threadId);
      if (current.goalRun || current.goalUsageOffset) {
        own(params.threadId);
        updateThreadState(dir, params.threadId, { goalRun: null, goalUsageOffset: null });
      }
      reply(id, result);
      return true;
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
      if (['thread/settings/update', 'turn/settings/update', 'thread/shellCommand', 'thread/fork', 'thread/revert', 'thread/inject_items', 'review/start'].includes(method) || method === 'thread/resume' && !shared ||
          method?.startsWith('thread/queue/') || method === 'turn/start' && !isGemini(selected(params) ?? thread.choice?.model)) {
        throw new Error('Finish or interrupt the active Gemini turn first');
      }
    }
    if (thread.choice && method === 'review/start') throw new Error('Select a Codex or Claude model for this command');
    if (method === 'thread/settings/update') {
      const model = selected(params) ?? thread.choice?.model;
      if (isGemini(model)) {
        const choice = selectModel(backend.families, model, effortOf(params) ?? thread.choice?.effort);
        own(params.threadId);
        if (!thread.choice) await guardActiveCodexGoal(params.threadId, call);
        const { threadId, model: ignored, effort, collaborationMode, serviceTier, ...other } = params;
        if (Object.keys(other).length) await call(method, { threadId, ...other });
        updateThreadState(dir, threadId, { selection: choice });
        thread.choice = choice;
        reply(id, {}); notify('thread/settings/updated', { threadId, threadSettings: settings(thread.settings, choice) });
        return true;
      }
      if (thread.choice) {
        own(params.threadId);
        await ensureRecovered(params.threadId, call);
        await reconcileGoalRun(params.threadId, call);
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
    const threadId = message.params?.threadId;
    const thread = threads.get(threadId);
    if (thread && message.method === 'thread/settings/updated') {
      thread.settings = message.params.threadSettings;
      if (thread.choice) return { ...message, params: { ...message.params, threadSettings: settings(thread.settings, thread.choice) } };
    }
    if (message.method === 'thread/goal/updated' && message.params?.goal && validId(threadId)) {
      const state = readState(dir, threadId);
      const liveRun = (running.get(threadId)?.isGoal || activatingGoals.has(threadId)) ? state.goalRun : null;
      const projected = projectGoal(message.params.goal, liveRun, state.goalUsageOffset, Date.now());
      if (projected !== message.params.goal) {
        return { ...message, params: { ...message.params, goal: projected } };
      }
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
  return { handle, opened, notification, own, reconcileGoalRun, beginUnsubscribe, isRunning: id => running.has(id), async close() {
    if (shared) { for (const id of attached) shared.detach(id, send); attached.clear(); return; }
    for (const { controller } of running.values()) controller.abort();
    await Promise.allSettled([...running.values()].map(turn => turn.done));
    for (const threadId of writers.keys()) release(threadId);
  } };
}
