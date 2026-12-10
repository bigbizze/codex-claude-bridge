import { homedir, hostname } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromResponses } from '../history.mjs';
import { displayRecord } from './timeline.mjs';
import { exportConversation, importConversation } from '../adapters/agy/guard.mjs';
import { copyConversation } from '../adapters/agy/store.mjs';
import { syncKey, toInjectItems } from '../adapters/codex/project.mjs';
import { appendRecord, itemKey, ledgerRevision, nextRecord, readLedger, validId } from './ledger.mjs';
import { planInjectBatches } from './gemini-goal.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function statePath(dir, id) {
  if (!validId(id)) throw new Error('Invalid sync thread ID');
  return join(dir, id + '.json');
}
export function readState(dir, id) {
  try {
    const state = JSON.parse(readFileSync(statePath(dir, id), 'utf8'));
    if (!Array.isArray(state.segments)) throw new Error('Invalid Gemini segment state');
    return state;
  } catch (error) { if (error.code === 'ENOENT') return { segments: [] }; throw error; }
}
function save(dir, id, state) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, statePath(dir, id));
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally { rmSync(tmp, { force: true }); }
}
export function pendingSegment(dir, id) {
  return readState(dir, id).segments.find(segment => segment.pendingSync);
}
export function updateThreadState(dir, id, patch) {
  if (syncInProgress(dir, id)) throw new Error('Gemini sync in progress for this thread');
  save(dir, id, { ...readState(dir, id), ...patch });
}
// Codex keeps Gemini items injected after a kept turn and removes the ones after
// a removed turn. Each kept segment still matches its agy conversation. A fork
// gets its own copy of every kept conversation, because a later rewind in the
// fork can make an older segment the one that continues. If a copy fails, that
// segment imports the Codex history again. A helper fork never runs Gemini, so
// it gets no Gemini state.
export async function cutGeminiHistory(dir, source, target, cutAnchors, helper = false,
  { deferGoalContinuation = false, cwd, home = homedir(), stateDir, exportConv = exportConversation, importConv = importConversation } = {}) {
  const { selection, segments, goalUsageOffset } = readState(dir, source);
  if (!selection && !segments.length && !goalUsageOffset) return [];
  const removed = segments.filter(segment => cutAnchors.includes(segment.afterCodexTurnId));
  const kept = segments.filter(segment => !removed.includes(segment));
  const removedTurnIds = removed.flatMap(segment => segment.display?.map(record => record.turn.id) ?? []);
  if (helper) return removedTurnIds;
  if (source !== target) {
    const activeByAnchor = new Map();
    kept.forEach((segment, index) => {
      if (segment.agyConversationId) activeByAnchor.set(segment.afterCodexTurnId ?? null, index);
    });
    for (const [index, segment] of kept.entries()) {
      if (!segment.agyConversationId) continue;
      if (activeByAnchor.get(segment.afterCodexTurnId ?? null) !== index) {
        const { goalDirty: _dropped, ...superseded } = segment;
        kept[index] = { ...superseded, agyConversationId: undefined };
        continue;
      }
      try {
        if (segment.goalDirty) {
          const agyOpts = { home, ...(stateDir && { stateDir }) };
          const exported = await exportConv(segment.agyConversationId, agyOpts);
          if (exported.source?.value?.some(row => row.idx >= segment.syncedStepCount)) {
            throw new Error('Unsynced Antigravity steps');
          }
          const targetCwd = cwd ?? segment.cwd;
          const cleaned = { ...exported, entries: exported.entries.filter(entry => entry.kind !== 'artifact') };
          const rebuilt = await importConv(cleaned, { ...agyOpts, cwd: targetCwd });
          const { goalDirty: _dropped, ...cleanSegment } = segment;
          kept[index] = { ...cleanSegment, cwd: targetCwd, agyConversationId: rebuilt.conversationId,
            importedStepCount: rebuilt.importedStepCount, syncedStepCount: rebuilt.importedStepCount };
        } else {
          kept[index] = { ...segment, agyConversationId: await copyConversation(home, segment.agyConversationId) };
        }
      } catch {
        const { goalDirty: _dropped, ...cleanSegment } = segment;
        kept[index] = { ...cleanSegment, agyConversationId: undefined };
      }
    }
    updateThreadState(dir, target, { selection, segments: kept,
      ...(deferGoalContinuation && goalUsageOffset ? { goalUsageOffset } : {}) });
    return removedTurnIds;
  }
  updateThreadState(dir, target, { selection, segments: kept });
  return removedTurnIds;
}
export function displaySegments(dir, id) {
  return readState(dir, id).segments.filter(segment => segment.display?.length);
}

function readRollout(path, threadId, allowMissing) {
  let bytes;
  try { bytes = readFileSync(path); }
  catch (error) { if (allowMissing && error.code === 'ENOENT') return Buffer.alloc(0); throw error; }
  const newline = bytes.indexOf(10);
  if (newline < 0 || bytes.at(-1) !== 10) throw new Error('Incomplete Codex rollout');
  const head = JSON.parse(bytes.subarray(0, newline));
  if (head.type !== 'session_meta' || head.payload.id !== threadId) throw new Error('Unexpected Codex rollout identity');
  return bytes;
}

// Codex appends rollout lines asynchronously, so a read can land mid-line.
async function rollout(path, threadId, allowMissing) {
  for (let attempt = 0; ; attempt++) {
    try { return readRollout(path, threadId, allowMissing); }
    catch (error) {
      if (error.message !== 'Incomplete Codex rollout' || attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

export function threadName(text) {
  const line = text?.replace(/\s+/g, ' ').trim();
  if (!line) return 'Gemini';
  if (line.length <= 60) return line;
  const prefix = [];
  for (const { segment } of new Intl.Segmenter().segment(line)) {
    if (prefix.length === 60) return prefix.slice(0, 59).join('').trimEnd() + '…';
    prefix.push(segment);
  }
  return line;
}

export async function prepareSyncThread(ctx, name = 'Gemini') {
  const bytes = await rollout(ctx.path, ctx.threadId, true);
  if (bytes.length) return bytes;
  // A new Codex thread without a rollout cannot be resumed after a crash.
  // Naming it persists the empty thread without injecting a model message.
  await ctx.call('thread/name/set', { threadId: ctx.threadId, name });
  return rollout(ctx.path, ctx.threadId);
}

function batchPresent(bytes, pending) {
  const { offset, prefixHash, keys } = pending;
  if (bytes.length < offset || digest(bytes.subarray(0, offset)) !== prefixHash) throw new Error('Codex rollout prefix changed during Gemini sync');
  const seen = [];
  let rows = bytes.subarray(offset).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => !(row.type === 'event_msg' && row.payload.type === 'thread_settings_applied'));
  const boundary = rows.findIndex(row => row.type === 'turn_context');
  if (boundary >= 0) {
    const setup = rows.slice(0, boundary);
    if (setup.at(-1)?.type !== 'world_state' || setup.slice(0,-1).some(row =>
      row.type !== 'response_item' || !['additional_tools','message'].includes(row.payload.type) ||
      !['developer','user'].includes(row.payload.role) || (row.payload.type === 'message' && keys.includes(syncKey(row.payload))))) {
      throw new Error('Unrecognized initial Codex rollout during Gemini sync');
    }
    rows = rows.slice(boundary + 1);
  }
  for (const row of rows) {
    if (row.type === 'response_item') seen.push(syncKey(row.payload));
    else if (row.type !== 'event_msg' || ['task_started', 'turn_started', 'turn_aborted', 'thread_rolled_back'].includes(row.payload.type)) {
      throw new Error('Codex history changed during Gemini sync');
    }
  }
  if (!seen.length) return false;
  if (seen.length !== keys.length || seen.some((key, i) => key !== keys[i])) throw new Error('Partial or conflicting Gemini sync in Codex rollout');
  return true;
}

function recordBatch(dir, threadId, pending) {
  const ledger = readLedger(dir, threadId);
  let chain = ledger.findLast(row => row.kind === 'item')?.chain;
  for (const [index, entry] of fromResponses(pending.items).entries.entries()) {
    const key = itemKey(entry);
    if (!key) continue;
    const previous = ledger.find(row => row.batch === pending.batch && row.index === index);
    if (previous) {
      if (previous.key !== key || previous.turnId !== pending.turnId) throw new Error('Gemini sync ledger conflict');
      continue;
    }
    const record = nextRecord(chain, key, null, { provider: 'google', model: pending.model, turnId: pending.turnId });
    appendRecord(dir, threadId, { ...record, batch: pending.batch, index });
    chain = record.chain;
  }
}

function writerGroupExited(pending) {
  if (pending.host !== hostname() || !Number.isSafeInteger(pending.writerGroup) || pending.writerGroup <= 1) return false;
  try { process.kill(-pending.writerGroup, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

// An app-server can finish a dispatched append after its client disconnects.
async function finish(ctx, state, segment) {
  const { dir, threadId, path, ownerId, call } = ctx;
  const pending = segment.pendingSync;
  if (!validId(ownerId) || !pending.items.length || pending.items.length !== pending.keys.length ||
    pending.items.some((item,i) => syncKey(item) !== pending.keys[i])) throw new Error('Invalid Gemini sync journal');
  // Establish that the previous writer exited before examining its final rollout.
  const fenced = pending.ownerId && writerGroupExited(pending);
  const present = batchPresent(await rollout(path, threadId), pending);
  if (!present) {
    if (pending.ownerId && !fenced && (ctx.sharedServer || pending.sharedServer || pending.writerGroup)) {
      throw new Error('Gemini history append is unconfirmed. The previous app-server may still commit it.');
    }
    if (pending.ownerId === ownerId) throw new Error('Gemini sync acknowledgement missing. Reconnect before retrying.');
    segment.pendingSync = { ...pending, ownerId, sharedServer: ctx.sharedServer || undefined, writerGroup: ctx.writerGroup, host: hostname() };
    save(dir, threadId, state);
    await call('thread/inject_items', { threadId, items: pending.items });
    if (!batchPresent(await rollout(path, threadId), pending)) throw new Error('Codex acknowledged Gemini sync without persisting its items');
  }
  recordBatch(dir, threadId, pending);
  segment.syncedStepCount = pending.end;
  segment.ledgerRevision = ledgerRevision(dir, threadId);
  const isFinal = pending.final !== false;
  if (isFinal) {
    if (state.terminal?.turnId === pending.turnId) delete state.terminal;
    if (pending.goalDirty) segment.goalDirty = true;
    if (pending.display) (segment.display ??= []).push(pending.display);
  } else if (state.terminal?.turnId === pending.turnId) {
    state.terminal = { ...state.terminal, refusalAnchor: [...(state.terminal.refusalAnchor ?? []), ...pending.keys] };
  }
  delete segment.pendingSync;
  save(dir, threadId, state);
}

const busy = new Set();
export const syncInProgress = (dir, id) => busy.has(statePath(dir, id));

async function exclusive(ctx, operation) {
  const key = statePath(ctx.dir, ctx.threadId);
  if (busy.has(key)) throw new Error('Gemini sync in progress for this thread');
  busy.add(key);
  try { return await operation(readState(ctx.dir, ctx.threadId)); }
  finally { busy.delete(key); }
}

export function recoverSync(ctx) {
  return exclusive(ctx, async state => {
    for (const segment of state.segments) if (segment.pendingSync) await finish(ctx, state, segment);
  });
}

// agy cancels ask_question over ACP and streams the question as text that it never stores.
export function unsavedQuestion(turn, entries) {
  const items = turn?.items ?? [];
  const last = items.at(-1);
  const call = items.at(-2);
  if (last?.type !== 'agentMessage' || call?.type !== 'dynamicToolCall' || call.tool !== 'ask_question') return null;
  const text = last.text.trim();
  if (!text) return null;
  const saved = entries.some(entry => entry.kind === 'message' && entry.role === 'assistant' &&
    entry.content.some(part => part.kind === 'text' && part.text.trim() === text));
  return saved ? null : text;
}

// Called after the terminal ACP result, including cancellation. fromStep is
// inclusive. The export includes all committed rows through the end of the turn.
export function syncGeminiTurn(ctx, { agyConversationId, importedStepCount, turnId, model, refusedSteps = [], refused, stopReason, turn, warnings, afterCodexTurnId, cwd, startedEmpty, goalDirty, refusalAnchor, chunkLimits }, read = exportConversation) {
  if (!validId(agyConversationId) || !validId(turnId) || !model || !Number.isSafeInteger(importedStepCount) || importedStepCount < 0) {
    throw new Error('Invalid Gemini turn identity');
  }
  return exclusive(ctx, async state => {
    for (const segment of state.segments) if (segment.pendingSync) await finish(ctx, state, segment);
    let segment = state.segments.find(entry => entry.agyConversationId === agyConversationId);
    if (!segment) {
      segment = { agyConversationId, afterCodexTurnId, cwd, startedEmpty, importedStepCount, syncedStepCount: importedStepCount };
      state.segments.push(segment);
    }
    if (segment.importedStepCount !== importedStepCount) throw new Error('Gemini segment import boundary changed');
    if (segment.display?.some(record => record.turn.id === turnId)) return;
    if (turn && turn.id !== turnId) throw new Error('Gemini display turn ID mismatch');
    const display = turn && displayRecord(turn, model, warnings);
    if (display && stopReason) display.stopReason = stopReason;
    const fromStep = segment.syncedStepCount;
    const history = await read(agyConversationId, { fromStep });
    const rows = history.source.value;
    if (rows.some((row, index) => row.idx !== fromStep + index)) throw new Error('Non-contiguous Gemini step range');
    const excluded = new Set(refusedSteps);
    const lastReply = history.entries.findLast(entry => entry.role === 'assistant');
    if (refused && lastReply) excluded.add(lastReply.stepIndex);
    const entries = history.entries.map(entry => entry.role === 'assistant' && excluded.has(entry.stepIndex)
      ? { ...entry, refusal: { provider: 'google' } } : entry);
    const question = rows.length ? unsavedQuestion(turn, history.entries) : null;
    if (question) entries.push({ id: 'bridge:question:' + turnId, origin: [], stepIndex: rows.at(-1).idx,
      kind: 'message', role: 'assistant', content: [{ kind: 'text', text: question }] });
    const batches = planInjectBatches(fromStep, rows.length, entries,
      batchEntries => toInjectItems({ ...history, entries: batchEntries }), chunkLimits);
    const priorAnchor = (state.terminal?.turnId === turnId ? state.terminal.refusalAnchor : undefined) ?? refusalAnchor ?? [];
    const anchorKeys = [...priorAnchor, ...batches.flatMap(batch => batch.items.map(syncKey))];
    if (display && refused && lastReply && anchorKeys.length) {
      display.refusal = { anchor: anchorKeys, content: lastReply.content };
    }
    const end = fromStep + rows.length;
    if (!batches.length) {
      if (state.terminal?.turnId === turnId) delete state.terminal;
      if (goalDirty) segment.goalDirty = true;
      segment.ledgerRevision = ledgerRevision(ctx.dir, ctx.threadId);
      if (display) (segment.display ??= []).push(display);
      segment.syncedStepCount = end;
      save(ctx.dir, ctx.threadId, state);
      return;
    }
    for (const batch of batches) {
      const bytes = await prepareSyncThread(ctx);
      segment.pendingSync = {
        batch: randomUUID(), turnId, model, start: batch.start, end: batch.end, offset: bytes.length,
        prefixHash: digest(bytes), keys: batch.items.map(syncKey), items: batch.items, final: batch.final,
        ...(batch.final && { display, ...(goalDirty && { goalDirty: true }) }),
      };
      save(ctx.dir, ctx.threadId, state);
      await finish(ctx, state, segment);
    }
  });
}
