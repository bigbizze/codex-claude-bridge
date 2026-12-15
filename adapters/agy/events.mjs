import { basename } from 'node:path';

// clientId lets the TUI recognize the echo of a message it already shows.
export function beginTurn(id, input, itemId, now, clientId = null) {
  const item = { type: 'userMessage', id: itemId, clientId, content: input, startedAtMs: now, completedAtMs: now };
  return { id, rootTurnId: id, items: [item], itemsView: 'full', status: 'inProgress', error: null,
    startedAt: Math.floor(now / 1000), completedAt: null, durationMs: null };
}

function event(stage, item, now) {
  return { method: 'item/' + stage, params: { item, [stage + 'AtMs']: now } };
}

function closeMessage(items, now, events) {
  const last = items.at(-1);
  if (last?.type !== 'agentMessage' || last.completedAtMs != null) return items;
  const hint = /^⚠\uFE0F?\s*Verification Required$/u.test(last.text.trim())
    ? '\nOpen agy in a terminal, send a prompt, and follow the Eligibility Check link. Then retry here.' : '';
  const item = { ...last, completedAtMs: now, text: last.text + hint };
  if (hint) events.push({ method: 'item/agentMessage/delta', params: { itemId: last.id, delta: hint } });
  events.push(event('completed', item, now));
  return [...items.slice(0, -1), item];
}

export function appendUserMessage(turn, input, itemId, now, clientId = null) {
  const events = [];
  const item = { type: 'userMessage', id: itemId, clientId, content: input, startedAtMs: now, completedAtMs: now };
  const items = [...closeMessage(turn.items, now, events), item];
  events.push(event('started', item, now), event('completed', item, now));
  return { turn: { ...turn, items }, events };
}

function commandFor(update, cwd) {
  const input = update.rawInput ?? {};
  const effectiveCwd = typeof cwd === 'string' ? cwd : '';
  if (update.kind === 'execute' && typeof input.CommandLine === 'string') {
    return { command: input.CommandLine, cwd: typeof input.Cwd === 'string' ? input.Cwd : effectiveCwd, commandActions: [{ type: 'unknown', command: input.CommandLine }] };
  }
  if (update.kind === 'read' && typeof input.Path === 'string') {
    const command = 'read ' + input.Path;
    return { command, cwd: effectiveCwd, commandActions: [{ type: 'read', command, name: basename(input.Path), path: input.Path }] };
  }
  return null;
}

function textParts(update, preferOutput = false) {
  const parts = (update.content ?? []).filter(part => part.content?.type === 'text').map(part => part.content.text);
  if (parts.length || update.rawOutput == null) return parts;
  if (typeof update.rawOutput === 'string') return [update.rawOutput];
  if (preferOutput && typeof update.rawOutput.output === 'string') return [update.rawOutput.output];
  return [JSON.stringify(update.rawOutput)];
}

function outputText(update) {
  const parts = textParts(update, true);
  return parts.length ? parts.join('\n') : null;
}

export function applyUpdate(turn, update, newId, now, cwd = '') {
  let items = turn.items;
  const events = [];
  if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
    let item = items.at(-1);
    if (item?.type !== 'agentMessage' || item.completedAtMs != null) {
      item = { type: 'agentMessage', id: newId, text: '', phase: null, moderation: null, memoryCitation: null,
        delivery: null, questions: null, startedAtMs: now, completedAtMs: null };
      events.push(event('started', item, now));
      items = [...items, item];
    }
    const delta = update.content.text;
    items = [...items.slice(0, -1), { ...item, text: item.text + delta }];
    events.push({ method: 'item/agentMessage/delta', params: { itemId: item.id, delta } });
  } else if (['tool_call','tool_call_update'].includes(update.sessionUpdate)) {
    items = closeMessage(items, now, events);
    const prior = items.find(item => ['dynamicToolCall','commandExecution'].includes(item.type) && item.id === update.toolCallId);
    const command = !prior && commandFor(update, cwd);
    const item = prior ?? (command
      ? { type: 'commandExecution', id: update.toolCallId, pluginId: null, scriptPath: null, ...command, processId: null,
        source: 'agent', status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null, startedAtMs: now, completedAtMs: null }
      : { type: 'dynamicToolCall', id: update.toolCallId, namespace: 'antigravity',
        tool: update.name || update.title || update.kind || 'tool', arguments: update.rawInput ?? {}, status: 'inProgress',
        contentItems: null, success: null, durationMs: null, startedAtMs: now, completedAtMs: null });
    if (!prior) { items = [...items, item]; events.push(event('started', item, now)); }
    if (item.status === 'inProgress' && ['completed','failed'].includes(update.status) && item.type === 'commandExecution') {
      const exitCode = Number.isInteger(update.rawOutput?.exit_code) ? update.rawOutput.exit_code : null;
      const completed = { ...item, status: update.status, aggregatedOutput: outputText(update), exitCode,
        completedAtMs: now, durationMs: now - item.startedAtMs };
      items = items.map(old => old === item ? completed : old);
      events.push(event('completed', completed, now));
    } else if (item.status === 'inProgress' && ['completed','failed'].includes(update.status)) {
      const contentItems = textParts(update).map(text => ({ type: 'inputText', text }));
      const completed = { ...item, contentItems, status: update.status, success: update.status === 'completed',
        completedAtMs: now, durationMs: now - item.startedAtMs };
      items = items.map(old => old === item ? completed : old);
      events.push(event('completed', completed, now));
    }
  }
  return { turn: { ...turn, items }, events };
}

export function endTurn(turn, status, error, now) {
  const events = [];
  const items = closeMessage(turn.items, now, events).map(item => {
    if (item.type === 'commandExecution' && item.status === 'inProgress') {
      const failed = { ...item, status: 'failed', durationMs: now - item.startedAtMs, completedAtMs: now, aggregatedOutput: 'The tool outcome is unknown.' };
      events.push(event('completed', failed, now));
      return failed;
    }
    if (item.type !== 'dynamicToolCall' || item.status !== 'inProgress') return item;
    const failed = { ...item, status: 'failed', success: false, durationMs: now - item.startedAtMs, completedAtMs: now,
      contentItems: [{ type: 'inputText', text: 'The tool outcome is unknown.' }] };
    events.push(event('completed', failed, now));
    return failed;
  });
  return { turn: { ...turn, items, status, completedAt: Math.floor(now / 1000), durationMs: now - items[0].startedAtMs,
    error: error ? { message: error.message, codexErrorInfo: null, additionalDetails: null } : null }, events };
}
