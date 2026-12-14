import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { acpPrompt } from '../adapters/agy/prompt.mjs';
import { acpMcpServers } from '../adapters/agy/mcp.mjs';
import { geminiSkills } from '../adapters/agy/skills.mjs';
import { acpCheck } from '../adapters/agy/acp-check.mjs';
import { assertResumable, exportConversation, importConversation } from '../adapters/agy/guard.mjs';
import { appendUserMessage, applyUpdate, endTurn } from '../adapters/agy/events.mjs';
import { captureHistory } from './capture.mjs';
import { prepareSyncThread, readState, recoverSync, syncGeminiTurn, threadName, updateThreadState } from './sync.mjs';
import { ledgerRevision } from './ledger.mjs';
import { syncKey } from '../adapters/codex/project.mjs';
import { displayRecord } from './timeline.mjs';
import { createGoalMonitor, resetGoalStepOnSteer, trackGoalUpdate } from './gemini-goal.mjs';

export async function recoverTerminal(ctx) {
  await recoverSync(ctx);
  const saved = readState(ctx.dir, ctx.threadId).terminal;
  if (saved) await syncGeminiTurn(ctx, saved);
}

export function importableConversation(history, segments) {
  // Backend A's tool definitions and developer instructions configure its
  // own loop. Antigravity supplies both for its loop.
  const entries = history.entries.filter(entry => entry.kind !== 'tool_definitions' &&
    !(entry.kind === 'message' && ['developer','system'].includes(entry.role)));
  const keys = history.source.value.map(item => {
    try { return syncKey(item); } catch { return null; }
  });
  for (const { refusal } of segments.flatMap(segment => segment.display ?? [])) {
    if (!refusal) continue;
    const matches = [];
    for (let i = 0; i <= keys.length - refusal.anchor.length; i++) {
      if (refusal.anchor.every((key, n) => key === keys[i + n])) matches.push(i + refusal.anchor.length - 1);
    }
    if (!matches.length) continue;
    if (matches.length > 1) throw new Error('Cannot locate the Gemini refusal unambiguously in active history');
    const index = entries.findLastIndex(entry => entry.origin?.[0] === matches[0]);
    if (index < 0) throw new Error('Gemini refusal anchor is unavailable');
    entries.splice(index + 1, 0, { kind: 'message', role: 'assistant', content: refusal.content, refusal: { provider: 'google' } });
  }
  return { ...history, entries };
}

async function openSegment(ctx, backend, lastTurn, ask, signal) {
  const state = readState(ctx.dir, ctx.threadId);
  const segment = state.segments.findLast(entry => entry.agyConversationId);
  const anchor = lastTurn?.id ?? null;
  try {
    if (segment && segment.afterCodexTurnId === anchor && segment.ledgerRevision === ledgerRevision(ctx.dir, ctx.threadId)) {
      if (segment.goalDirty) {
        await assertResumable(segment.agyConversationId, { ...backend.facts, signal });
        const extra = await exportConversation(segment.agyConversationId, { ...backend.facts, fromStep: segment.syncedStepCount });
        if (!extra.source.value.length) {
          const exported = await exportConversation(segment.agyConversationId, { ...backend.facts });
          signal.throwIfAborted();
          const cleaned = { ...exported, entries: exported.entries.filter(entry => entry.kind !== 'artifact') };
          const imported = await importConversation(cleaned, { ...backend.facts, cwd: ctx.cwd, signal });
          return { agyConversationId: imported.conversationId, importedStepCount: imported.importedStepCount };
        }
      } else if (segment.cwd === ctx.cwd) {
        await assertResumable(segment.agyConversationId, { ...backend.facts, signal });
        const extra = await exportConversation(segment.agyConversationId, { ...backend.facts, fromStep: segment.syncedStepCount });
        if (!extra.source.value.length) return { ...segment };
      }
    }
    // A thread with segments but no agy conversation (a failed fork copy) has history to import.
    if (!lastTurn && !state.segments.length) return { importedStepCount: 0 };
    if (!lastTurn) throw new Error('Codex has no native turn to sample for this segment');
    const history = await captureHistory({ ...ctx, expectedTurnId: anchor });
    signal.throwIfAborted();
    const imported = await importConversation(importableConversation(history, state.segments), { ...backend.facts, cwd: ctx.cwd, signal });
    return { agyConversationId: imported.conversationId, importedStepCount: imported.importedStepCount };
  } catch (error) {
    signal.throwIfAborted();
    const choice = await ask('history', error.message, ['Cancel', 'Start Gemini with no earlier history']);
    if (choice !== 'Start Gemini with no earlier history') throw new Error('Gemini history import cancelled.');
    return { importedStepCount: 0, startedEmpty: true };
  }
}

const defaultIdleMs = 180000;
const contentUpdates = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);

function geminiIdleMs() {
  const raw = process.env.CODEX_GEMINI_IDLE_MS;
  if (raw === undefined || raw === '') return defaultIdleMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultIdleMs;
}

export async function runGeminiTurn(ctx, backend, selection, initial, signal, emit, ask, goal = null, steer = null) {
  const activeSteer = steer ?? { queue: [], closed: false, notify: null, skillNames: null };
  const idleMs = geminiIdleMs();
  const idleCheckMs = Math.min(5000, Math.max(10, Math.floor(idleMs / 2)));
  let turn = initial, segment, lastTurn, error, stopReason, usage = null, cancelReason = null, syncFailed = false, prompted = false;
  let idleCheckIns = 0, idleEnded = false;
  let monitor = goal ? createGoalMonitor(goal.baseTokensUsed ?? 0, goal.tokenBudget ?? null) : null;
  let lastCheckpointAt = 0;
  const warnings = [];
  function record(visible) {
    return { agyConversationId: segment.agyConversationId, importedStepCount: segment.importedStepCount,
      cwd: ctx.cwd, startedEmpty: segment.startedEmpty, afterCodexTurnId: lastTurn?.id ?? null, model: selection.model,
      turnId: visible.id, turn: visible, warnings, stopReason, refused: ['refusal','content_filter','refused'].includes(stopReason),
      ...(goal && { goalDirty: true }) };
  }
  function checkpoint(force = false) {
    const now = Date.now();
    if (goal && !force && now - lastCheckpointAt < 5000) return;
    lastCheckpointAt = now;
    const interrupted = endTurn(turn, 'interrupted', undefined, now).turn;
    const patch = { terminal: record(displayRecord(interrupted, selection.model).turn) };
    if (goal) {
      const current = readState(ctx.dir, ctx.threadId);
      if (current.goalRun?.turnId === turn.id) patch.goalRun = { ...current.goalRun, liveTokens: monitor.liveTokens };
    }
    updateThreadState(ctx.dir, ctx.threadId, patch);
  }
  function apply(result, forceCheckpoint = false) {
    turn = result.turn;
    if (prompted && turn.status === 'inProgress' && result.events.length) {
      const hasCompleted = result.events.some(event => event.method === 'item/completed');
      if (!goal || forceCheckpoint || hasCompleted) checkpoint(forceCheckpoint);
    }
    for (const event of result.events) emit(event.method, event.params);
  }
  try {
    await recoverTerminal(ctx);
    if (ctx.reconcileGoalRun) await ctx.reconcileGoalRun();
    const catalog = (await ctx.call('skills/list', { cwds: [ctx.cwd], forceReload: true })).data.find(entry => entry.cwd === ctx.cwd)?.skills ?? [];
    // ctx.dir is the threads folder in the bridge state folder.
    const skills = geminiSkills(catalog, ctx.cwd, { stateDir: dirname(ctx.dir) });
    if (steer) steer.skillNames = skills.names;
    for (const message of skills.warnings) {
      warnings.push(message);
      emit('warning', { message });
    }
    const prompt = goal
      ? [{ type: 'text', text: goal.acpText }]
      : await acpPrompt(turn.items[0].content, ctx.cwd, skills.names);
    await prepareSyncThread(ctx, goal ? threadName(goal.objective) : threadName(turn.items[0].content.map(part => part.text).join(' ')));
    const page = await ctx.call('thread/turns/list', { threadId: ctx.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    lastTurn = page.data[0];
    if (lastTurn?.status === 'inProgress') throw new Error('Wait for the Codex turn to finish.');
    const state = readState(ctx.dir, ctx.threadId);
    if (!state.segments.length) {
      const message = 'Antigravity runs tools with its own permissions and sandbox settings.';
      warnings.push(message);
      emit('warning', { message });
    }
    segment = await openSegment(ctx, backend, lastTurn, ask, signal);
    if (segment.startedEmpty) warnings.push('Started with no earlier history.');
    signal.throwIfAborted();
    const codexConfig = await ctx.call('config/read', { cwd: ctx.cwd, includeLayers: false });
    const configuredMcp = codexConfig?.config?.mcp_servers ?? null;
    await acpCheck(backend.facts, homedir(), ctx.cwd, async (call, capabilities) => {
      if (prompt.some(block => block.type === 'image') && !capabilities.promptCapabilities?.image) {
        throw new Error('This Antigravity version does not accept images');
      }
      const mcp = acpMcpServers(configuredMcp, {
        http: Boolean(capabilities.mcpCapabilities?.http),
      });
      for (const message of mcp.warnings) {
        warnings.push(message);
        emit('warning', { message });
      }
      const cwd = ctx.cwd;
      if (segment.agyConversationId) {
        await assertResumable(segment.agyConversationId, { ...backend.facts, signal });
        await call('session/load', { sessionId: segment.agyConversationId, cwd, mcpServers: mcp.servers });
      } else segment.agyConversationId = (await call('session/new', { cwd, mcpServers: mcp.servers })).result.sessionId;
      const sessionId = segment.agyConversationId;
      await call('session/set_model', { sessionId, modelId: selection.acpModel });
      signal.throwIfAborted();
      prompted = true;
      checkpoint(true);
      let currentPrompt = prompt;
      try {
        for (;;) {
          const steerController = new AbortController();
          const idleController = new AbortController();
          let promptActive = true;
          let sawUpdate = false;
          let lastContentAt = Date.now();
          let openPermissions = 0;
          const inFlightToolIds = new Set();
          const inFlightRunCommandIds = new Set();
          const backgroundedToolIds = new Set();
          const hasForegroundTool = () => {
            for (const id of inFlightToolIds) {
              if (!backgroundedToolIds.has(id)) return true;
            }
            return false;
          };
          const triggerSteerCancel = () => {
            if (!promptActive || signal.aborted || steerController.signal.aborted || idleController.signal.aborted ||
                !activeSteer.queue.length || !sawUpdate || hasForegroundTool() || openPermissions > 0) {
              return;
            }
            steerController.abort(new Error('Gemini turn steered'));
          };
          const checkIdle = () => {
            if (!promptActive || signal.aborted || steerController.signal.aborted || idleController.signal.aborted ||
                !sawUpdate || hasForegroundTool() || openPermissions > 0 || activeSteer.queue.length > 0) {
              return;
            }
            const now = Date.now();
            if (now - lastContentAt < idleMs) return;
            if (idleCheckIns === 0) {
              idleCheckIns = 1;
              const seconds = Math.max(1, Math.round((now - lastContentAt) / 1000));
              const warning = `Gemini produced no output for ${seconds}s. It may be waiting on a background command. Sending it a check-in prompt.`;
              warnings.push(warning);
              emit('warning', { message: warning });
              const checkInText = `[bridge] No output for ${seconds}s. If you are waiting on a background command, check its status now. Run long commands in the foreground.`;
              activeSteer.queue.push({
                input: [{ type: 'text', text: checkInText }],
                clientId: null,
                acpBlocks: [{ type: 'text', text: checkInText }],
              });
              triggerSteerCancel();
              return;
            }
            const warning = 'Gemini is still idle after a check-in. Ending the turn.';
            warnings.push(warning);
            emit('warning', { message: warning });
            idleEnded = true;
            activeSteer.closed = true;
            if (goal && !cancelReason) cancelReason = 'idleTimeout';
            idleController.abort(new Error('Gemini turn idle timeout'));
          };
          activeSteer.notify = triggerSteerCancel;
          const idleTimer = setInterval(checkIdle, idleCheckMs);
          let reply;
          try {
            reply = await call('session/prompt', { sessionId, prompt: currentPrompt }, {
              signal: AbortSignal.any([signal, steerController.signal, idleController.signal]),
              update: update => {
                if (update?.sessionUpdate && update.sessionUpdate !== 'available_commands_update') {
                  sawUpdate = true;
                }
                if (contentUpdates.has(update?.sessionUpdate)) {
                  lastContentAt = Date.now();
                }
                if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                  const id = update.toolCallId;
                  if (id) {
                    if (update.status === 'completed' || update.status === 'failed') {
                      inFlightToolIds.delete(id);
                      inFlightRunCommandIds.delete(id);
                      backgroundedToolIds.delete(id);
                    } else if (update.sessionUpdate === 'tool_call' || update.status === 'in_progress' || update.status === 'pending') {
                      inFlightToolIds.add(id);
                      if (update.name === 'run_command' || update.kind === 'execute') {
                        inFlightRunCommandIds.add(id);
                      }
                      if (update.status === 'background' || update.status === 'backgrounded') {
                        backgroundedToolIds.add(id);
                      }
                    }
                  }
                } else if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') &&
                    inFlightRunCommandIds.size > 0) {
                  // agy 1.5.30 keeps backgrounded run_command in_progress with no tool_call_update;
                  // a subsequent model chunk proves the command moved to the background.
                  for (const id of inFlightRunCommandIds) backgroundedToolIds.add(id);
                }
                let force = false;
                if (goal) {
                  const tracked = trackGoalUpdate(monitor, update);
                  monitor = tracked.monitor;
                  force = tracked.checkpoint && update.sessionUpdate === 'usage_update';
                  if (tracked.cancelReason && !cancelReason) {
                    cancelReason = tracked.cancelReason;
                    goal.abort(new Error('Gemini goal guardrail: ' + tracked.cancelReason));
                  }
                }
                const applied = applyUpdate(turn, update, randomUUID(), Date.now(), ctx.cwd);
                apply(applied, force);
                if (force && !applied.events.length && prompted && turn.status === 'inProgress') checkpoint(true);
                triggerSteerCancel();
              },
              permission: async request => {
                const cancelled = { outcome: { outcome: 'cancelled' } };
                if (signal.aborted || steerController.signal.aborted || idleController.signal.aborted) return cancelled;
                sawUpdate = true;
                lastContentAt = Date.now();
                openPermissions++;
                try {
                  if (ctx.approvalPolicy === 'never') {
                    const message = 'Gemini requested tool approval. The bridge denied it because the Codex approval policy is never.';
                    if (!warnings.includes(message)) {
                      warnings.push(message);
                      emit('warning', { message });
                    }
                    return cancelled;
                  }
                  const deny = request.options.find(option => option.kind === 'reject_once');
                  const allow = request.options.find(option => option.kind === 'allow_once');
                  if (!deny || !allow) return cancelled;
                  const answer = await ask(request.toolCall.toolCallId, (request.toolCall.title || 'Antigravity tool permission') + '\n' +
                    JSON.stringify(request.toolCall.rawInput ?? {}), ['Deny once', 'Allow once']);
                  if (!answer || signal.aborted || idleController.signal.aborted) return cancelled;
                  if (answer === 'Allow once') {
                    if (request.toolCall?.toolCallId) {
                      inFlightToolIds.add(request.toolCall.toolCallId);
                      if (request.toolCall.name === 'run_command' || request.toolCall.kind === 'execute') {
                        inFlightRunCommandIds.add(request.toolCall.toolCallId);
                      }
                    }
                    return { outcome: { outcome: 'selected', optionId: allow.optionId } };
                  }
                  return { outcome: { outcome: 'selected', optionId: deny.optionId } };
                } finally {
                  lastContentAt = Date.now();
                  // Defer until after acpCheck flushes the permission reply to agy stdin.
                  setImmediate(() => {
                    openPermissions--;
                    triggerSteerCancel();
                  });
                }
              },
            });
          } finally {
            clearInterval(idleTimer);
            promptActive = false;
            activeSteer.notify = null;
          }
          stopReason = reply.result.stopReason;
          if (typeof reply.result.usage?.totalTokens === 'number') {
            usage = { totalTokens: (usage?.totalTokens ?? 0) + reply.result.usage.totalTokens };
          }
          if (goal && usage?.totalTokens > monitor.liveTokens) {
            monitor = { ...monitor, liveTokens: usage.totalTokens };
          }
          if (goal && !cancelReason && monitor.tokenBudget != null && (monitor.baseTokensUsed + monitor.liveTokens) >= monitor.tokenBudget) {
            cancelReason = 'budgetLimited';
            goal.abort(new Error('Gemini goal reached its token budget.'));
          }
          const shouldSteer = !signal.aborted && !idleController.signal.aborted && Boolean(activeSteer.queue.length) &&
            (steerController.signal.aborted || stopReason === 'end_turn');
          if (!shouldSteer) break;
          const pending = activeSteer.queue.splice(0);
          stopReason = undefined;
          const nextPrompt = pending.flatMap(entry => entry.acpBlocks);
          if (nextPrompt.some(block => block.type === 'image') && !capabilities.promptCapabilities?.image) {
            throw new Error('This Antigravity version does not accept images');
          }
          for (const entry of pending) {
            apply(appendUserMessage(turn, entry.input, randomUUID(), Date.now(), entry.clientId), true);
          }
          if (goal) monitor = resetGoalStepOnSteer(monitor);
          currentPrompt = nextPrompt;
        }
      } finally {
        activeSteer.closed = true;
      }
    }, false, signal, [...(ctx.bypass ? ['--dangerously-skip-permissions'] : []), '--add-dir', skills.dir]);
  } catch (cause) { error = cause; }
  finally { activeSteer.closed = true; }
  if (signal.aborted && cancelReason === 'idleTimeout') cancelReason = null;
  const terminalStatus = signal.aborted || (stopReason === 'cancelled' && !idleEnded)
    ? 'interrupted'
    : error ? 'failed' : 'completed';
  apply(endTurn(turn, terminalStatus, error, Date.now()));
  const acpTurn = turn;
  if (prompted) {
    const saved = record(turn);
    updateThreadState(ctx.dir, ctx.threadId, { terminal: saved });
    try { await syncGeminiTurn(ctx, saved); }
    catch (cause) {
      syncFailed = true;
      turn = { ...turn, status: 'failed', error: { message: 'Gemini history sync failed: ' + cause.message, codexErrorInfo: null, additionalDetails: null } };
    }
  }
  return { turn, acpTurn, stopReason, usage, liveTokens: monitor?.liveTokens ?? 0, cancelReason, error, syncFailed };
}
