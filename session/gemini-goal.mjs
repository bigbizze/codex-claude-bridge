const verificationRequired = /^⚠\uFE0F?\s*Verification Required$/u;

const goalForegroundNote = 'Run commands in the foreground and wait for them to finish. Background commands stop when this turn ends.';

export function formatGoalDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${minutes}m${String(secs).padStart(2, '0')}s`;
}

function capObjective(text, max = 200) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  const prefix = value.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

export function buildGoalPauseNote(goal, usageOffset) {
  const objective = capObjective(goal?.objective, 200);
  const tokens = Math.max(0, Math.round(Number(usageOffset?.tokensUsed) || 0));
  const duration = formatGoalDuration(usageOffset?.timeUsedSeconds ?? 0);
  return `Goal state: a Gemini goal on this thread is paused. Objective: ${objective}. Gemini used ${tokens} tokens over ${duration}. The get_goal tool shows 0 usage because Codex does not store Gemini usage. Use /goal resume to continue the goal.`;
}

export function buildGoalPrompt(objective, { resume = false } = {}) {
  const text = String(objective ?? '');
  const base = resume ? '/goal Continue working toward the active thread goal:\n\n' + text : '/goal ' + text;
  return {
    acpText: base + '\n\n' + goalForegroundNote,
    displayText: resume ? '/goal resume' : '/goal ' + text,
  };
}

export function stripCodeForMarkers(text) {
  if (typeof text !== 'string' || !text) return '';
  const paragraphs = [];
  let current = [];
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fence.char}{${fence.len},}[ \\t]*$`);
      if (closeRe.test(line)) fence = null;
      continue;
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      if (current.length) { paragraphs.push(current.join('\n')); current = []; }
      fence = { char: open[1][0], len: open[1].length };
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      if (current.length) { paragraphs.push(current.join('\n')); current = []; }
    } else {
      current.push(line);
    }
  }
  if (current.length) paragraphs.push(current.join('\n'));
  return paragraphs.map(paragraph =>
    paragraph.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ''),
  ).join('\n\n');
}

export function parseGoalMarkers(text) {
  const plain = stripCodeForMarkers(text);
  return {
    complete: plain.includes('<!-- GOAL_COMPLETE -->'),
    cancelled: plain.includes('<!-- GOAL_CANCELLED -->'),
  };
}

export function isVerificationRequiredText(text) {
  return typeof text === 'string' && verificationRequired.test(text.trim());
}

export function isQuotaError(error) {
  if (!error) return false;
  const parts = [error.message, typeof error.data === 'string' ? error.data : JSON.stringify(error.data ?? '')]
    .filter(Boolean).join(' ');
  return /STOP_REASON_QUOTA_EXHAUSTED|quota[\s_-]*exhausted|rate[\s_-]*limit/i.test(parts);
}

// Ordinary Gemini operations may inspect a native goal even when the Codex feature is off.
export async function readOptionalGoal(call, threadId) {
  try { return (await call('thread/goal/get', { threadId })).goal; }
  catch (error) {
    if (error.message === 'goals feature is disabled') return null;
    throw error;
  }
}

export function projectGoal(codexGoal, goalRun, usageOffset, now) {
  if (!codexGoal) return null;
  const offsetApplies = Boolean(usageOffset && usageOffset.createdAt === codexGoal.createdAt);
  const offsetTokens = offsetApplies ? usageOffset.tokensUsed : 0;
  const offsetSeconds = offsetApplies ? usageOffset.timeUsedSeconds : 0;
  const runApplies = Boolean(
    goalRun &&
    goalRun.pendingStatus == null &&
    usageOffset?.lastAccountedTurnId !== goalRun.turnId &&
    (goalRun.codexCreatedAt === 0 || goalRun.codexCreatedAt === codexGoal.createdAt)
  );
  if (runApplies) {
    const liveTokens = goalRun.liveTokens ?? 0;
    const liveSeconds = Math.max(0, Math.floor((now - goalRun.startedAt) / 1000));
    const updatedAt = Math.max(codexGoal.updatedAt ?? 0, Math.floor(now / 1000));
    return {
      ...codexGoal,
      status: 'active',
      tokensUsed: (codexGoal.tokensUsed ?? 0) + offsetTokens + liveTokens,
      timeUsedSeconds: (codexGoal.timeUsedSeconds ?? 0) + offsetSeconds + liveSeconds,
      updatedAt,
    };
  }
  if (offsetApplies) {
    return {
      ...codexGoal,
      tokensUsed: (codexGoal.tokensUsed ?? 0) + offsetTokens,
      timeUsedSeconds: (codexGoal.timeUsedSeconds ?? 0) + offsetSeconds,
    };
  }
  return codexGoal;
}

export function createGoalMonitor(baseTokensUsed = 0, tokenBudget = null) {
  return {
    baseTokensUsed,
    tokenBudget,
    sawOutput: false,
    stepText: '',
    lastChunk: '',
    identicalZeroUsageChunks: 0,
    pendingToolIds: [],
    deferredToolIds: [],
    sawCompletedTool: false,
    deferredIdleCheck: false,
    idleSteps: 0,
    liveTokens: 0,
  };
}

export function resetGoalStepOnSteer(monitor) {
  return { ...createGoalMonitor(monitor.baseTokensUsed, monitor.tokenBudget), sawOutput: true, liveTokens: monitor.liveTokens };
}

export function trackGoalUpdate(monitor, update) {
  if (!update) return { monitor, cancelReason: null, checkpoint: false };
  if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
    const chunk = update.content.text;
    const stepText = monitor.stepText + chunk;
    const trimmed = chunk.trim();
    let cancelReason = null;
    if (isVerificationRequiredText(trimmed) || isVerificationRequiredText(stepText)) {
      cancelReason = 'verificationRequired';
    }
    let lastChunk = '';
    let identicalZeroUsageChunks = 0;
    // Only multi-word whole-message synthetic chunks (not single token deltas or whitespace)
    // emitted repeatedly with no intervening usage indicate a zero-usage stop-hook loop.
    if (/\S+\s+\S+/.test(trimmed)) {
      identicalZeroUsageChunks = trimmed === monitor.lastChunk ? monitor.identicalZeroUsageChunks + 1 : 1;
      lastChunk = trimmed;
      if (!cancelReason && identicalZeroUsageChunks >= 3) cancelReason = 'noProgress';
    }
    return {
      monitor: { ...monitor, sawOutput: true, stepText, lastChunk, identicalZeroUsageChunks },
      cancelReason,
      checkpoint: false,
    };
  }
  if (update.sessionUpdate === 'agent_thought_chunk') {
    return { monitor: { ...monitor, sawOutput: true, lastChunk: '', identicalZeroUsageChunks: 0 }, cancelReason: null, checkpoint: false };
  }
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const id = update.toolCallId;
    let pendingToolIds = monitor.pendingToolIds;
    let deferredToolIds = monitor.deferredToolIds;
    let sawCompletedTool = monitor.sawCompletedTool;
    let idleSteps = monitor.idleSteps;
    let deferredIdleCheck = monitor.deferredIdleCheck;
    let lastChunk = monitor.lastChunk;
    let identicalZeroUsageChunks = monitor.identicalZeroUsageChunks;
    let cancelReason = null;
    if (update.status === 'completed') {
      const wasDeferred = deferredToolIds.includes(id);
      pendingToolIds = pendingToolIds.filter(entry => entry !== id);
      deferredToolIds = deferredToolIds.filter(entry => entry !== id);
      if (!wasDeferred) sawCompletedTool = true;
      idleSteps = 0;
      deferredIdleCheck = false;
      lastChunk = '';
      identicalZeroUsageChunks = 0;
    } else if (update.status === 'failed') {
      pendingToolIds = pendingToolIds.filter(entry => entry !== id);
      deferredToolIds = deferredToolIds.filter(entry => entry !== id);
      if (deferredToolIds.length === 0 && deferredIdleCheck && !sawCompletedTool) {
        idleSteps += 1;
        deferredIdleCheck = false;
        if (idleSteps >= 3) cancelReason = 'noProgress';
      }
    } else if (update.sessionUpdate === 'tool_call' && id && !pendingToolIds.includes(id)) {
      pendingToolIds = [...pendingToolIds, id];
    }
    return {
      monitor: { ...monitor, sawOutput: true, pendingToolIds, deferredToolIds, sawCompletedTool, idleSteps, deferredIdleCheck, lastChunk, identicalZeroUsageChunks },
      cancelReason,
      checkpoint: ['completed', 'failed'].includes(update.status),
    };
  }
  if (update.sessionUpdate === 'usage_update') {
    if (!monitor.sawOutput || !(update.used > 0)) {
      return { monitor, cancelReason: null, checkpoint: false };
    }
    const liveTokens = monitor.liveTokens + update.used;
    let idleSteps = monitor.idleSteps;
    let deferredIdleCheck = monitor.deferredIdleCheck;
    const deferredToolIds = [...monitor.pendingToolIds];
    let cancelReason = null;
    if (monitor.tokenBudget != null && (monitor.baseTokensUsed + liveTokens) >= monitor.tokenBudget) {
      cancelReason = 'budgetLimited';
    } else if (isVerificationRequiredText(monitor.stepText)) {
      cancelReason = 'verificationRequired';
    } else {
      const markers = parseGoalMarkers(monitor.stepText);
      if (markers.complete || markers.cancelled) {
        deferredIdleCheck = false;
      } else if (monitor.sawCompletedTool) {
        idleSteps = 0;
        deferredIdleCheck = false;
      } else if (monitor.pendingToolIds.length > 0) {
        deferredIdleCheck = true;
      } else {
        idleSteps += 1;
        if (idleSteps >= 3) cancelReason = 'noProgress';
      }
    }
    return {
      monitor: {
        ...monitor,
        liveTokens,
        idleSteps,
        deferredIdleCheck,
        deferredToolIds,
        sawCompletedTool: false,
        stepText: '',
        lastChunk: '',
        identicalZeroUsageChunks: 0,
      },
      cancelReason,
      checkpoint: true,
    };
  }
  return { monitor, cancelReason: null, checkpoint: false };
}

export function endedOnQuestion(turn) {
  const items = turn?.items ?? [];
  const last = items.at(-1);
  const prev = items.at(-2);
  if (last?.type !== 'agentMessage' || prev?.type !== 'dynamicToolCall' || prev.tool !== 'ask_question' || prev.status !== 'failed') {
    return null;
  }
  return last.text.trim() || null;
}

export function classifyGoalEnd(turn, { stopReason, usage, liveTokens = 0, baseTokensUsed = 0, baseTimeUsedSeconds = 0, tokenBudget = null, cancelReason = null, error = null } = {}) {
  const tokensDelta = Math.max(0, usage?.totalTokens ?? 0, liveTokens ?? 0);
  const durationSeconds = Math.round((turn?.durationMs ?? 0) / 1000);
  if (cancelReason === 'budgetLimited' || (tokenBudget != null && (baseTokensUsed + tokensDelta) >= tokenBudget)) {
    return { status: 'budgetLimited', dirtySegment: true, tokensDelta, durationSeconds, warning: 'Gemini goal reached its token budget.' };
  }
  if (error && isQuotaError(error)) {
    return { status: 'usageLimited', dirtySegment: true, tokensDelta, durationSeconds, warning: 'Gemini goal hit usage limits.' };
  }
  if (cancelReason === 'verificationRequired') {
    return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds, warning: 'Gemini goal paused: Verification Required.' };
  }
  if (cancelReason === 'noProgress') {
    return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds, warning: 'Gemini goal paused after 3 steps with no tool progress.' };
  }
  if (cancelReason === 'idleTimeout') {
    return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds, warning: 'Gemini goal paused: no output after a check-in prompt. Use /goal resume to continue.' };
  }
  if (cancelReason === 'userInterrupt') {
    const totalTokens = baseTokensUsed + tokensDelta;
    const totalSeconds = baseTimeUsedSeconds + durationSeconds;
    return {
      status: 'paused',
      dirtySegment: true,
      tokensDelta,
      durationSeconds,
      warning: `Gemini goal paused (${totalTokens} tokens, ${formatGoalDuration(totalSeconds)}). Use /goal resume to continue.`,
    };
  }
  if (cancelReason || error || turn?.status !== 'completed') {
    return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds, warning: null };
  }
  const last = turn?.items?.at(-1);
  if (last?.type === 'agentMessage') {
    if (isVerificationRequiredText(last.text)) {
      return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds, warning: 'Gemini goal paused: Verification Required.' };
    }
    if (stopReason === 'end_turn' || stopReason === undefined) {
      const markers = parseGoalMarkers(last.text);
      if (markers.cancelled) return { status: 'paused', dirtySegment: false, tokensDelta, durationSeconds, warning: null };
      if (markers.complete) return { status: 'complete', dirtySegment: false, tokensDelta, durationSeconds, warning: null };
      if (endedOnQuestion(turn)) {
        return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds,
          warning: 'Gemini goal paused: Gemini asked a question. Answer it, then run /goal resume.' };
      }
    }
  }
  return { status: 'paused', dirtySegment: true, tokensDelta, durationSeconds, warning: null };
}

export function accountUsageOffset(offset, codexCreatedAt, turnId, tokensDelta, durationSeconds) {
  if (!codexCreatedAt) return offset ?? null;
  const base = offset && offset.createdAt === codexCreatedAt
    ? offset
    : { createdAt: codexCreatedAt, tokensUsed: 0, timeUsedSeconds: 0, lastAccountedTurnId: null };
  if (turnId && base.lastAccountedTurnId === turnId) return base;
  return {
    createdAt: codexCreatedAt,
    tokensUsed: base.tokensUsed + Math.max(0, tokensDelta ?? 0),
    timeUsedSeconds: base.timeUsedSeconds + Math.max(0, durationSeconds ?? 0),
    lastAccountedTurnId: turnId ?? base.lastAccountedTurnId,
  };
}

export function planInjectBatches(fromStep, rowCount, entries, projectEntries, { maxItems = 200, maxBytes = 2 * 1024 * 1024 } = {}) {
  const endStep = fromStep + rowCount;
  if (rowCount <= 0) return [];
  const lastResultStep = new Map();
  const byStep = new Map();
  for (const [index, entry] of entries.entries()) {
    const step = Number.isInteger(entry.stepIndex) ? entry.stepIndex : fromStep + Math.min(index, rowCount - 1);
    if (!byStep.has(step)) byStep.set(step, []);
    byStep.get(step).push(entry);
    if (entry.kind === 'tool_result' && entry.callId) {
      const prev = lastResultStep.get(entry.callId);
      if (prev === undefined || step > prev) lastResultStep.set(entry.callId, step);
    }
  }
  // Group contiguous steps into minimal safe units where no answered tool_call spans across a unit boundary.
  const units = [];
  let unitStart = fromStep;
  let unitEntries = [];
  const openCalls = new Map();
  for (let step = fromStep; step < endStep; step++) {
    const stepEntries = byStep.get(step) ?? [];
    for (const entry of stepEntries) {
      unitEntries.push(entry);
      if (entry.kind === 'tool_call' && entry.callId) {
        const resultAt = lastResultStep.get(entry.callId);
        if (resultAt !== undefined && resultAt > step) openCalls.set(entry.callId, resultAt);
      }
    }
    for (const [callId, resultAt] of openCalls) {
      if (resultAt <= step) openCalls.delete(callId);
    }
    if (openCalls.size === 0) {
      const items = projectEntries(unitEntries);
      const bytes = items.length ? Buffer.byteLength(JSON.stringify(items)) : 0;
      units.push({ start: unitStart, end: step + 1, items, bytes });
      unitStart = step + 1;
      unitEntries = [];
    }
  }
  if (unitStart < endStep) {
    const items = projectEntries(unitEntries);
    const bytes = items.length ? Buffer.byteLength(JSON.stringify(items)) : 0;
    units.push({ start: unitStart, end: endStep, items, bytes });
  }
  const batches = [];
  let current = null;
  for (const unit of units) {
    if (!current) {
      current = { start: unit.start, end: unit.end, items: [...unit.items], bytes: unit.bytes };
      continue;
    }
    if (!unit.items.length) {
      current.end = unit.end;
      continue;
    }
    if (!current.items.length) {
      current.end = unit.end;
      current.items = [...unit.items];
      current.bytes = unit.bytes;
      continue;
    }
    if (current.items.length + unit.items.length <= maxItems && current.bytes + unit.bytes <= maxBytes) {
      current.end = unit.end;
      current.items.push(...unit.items);
      current.bytes += unit.bytes;
    } else {
      batches.push(current);
      current = { start: unit.start, end: unit.end, items: [...unit.items], bytes: unit.bytes };
    }
  }
  if (current && current.items.length) batches.push(current);
  return batches.map((batch, index) => ({
    start: batch.start,
    end: batch.end,
    items: batch.items,
    final: index === batches.length - 1,
  }));
}
