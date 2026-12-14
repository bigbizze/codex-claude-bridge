import { statuses, stepTypes } from './descriptors.mjs';
import { parseImageData } from '../../image-data.mjs';
import { agentMessageText } from '../../agent-message.mjs';

export const unknownOutcome = 'The tool outcome is unknown.';
const done = statuses.CORTEX_STEP_STATUS_DONE;
const error = statuses.CORTEX_STEP_STATUS_ERROR;

function textOf(parts) {
  if (!parts.every(part => part.kind === 'text' && typeof part.text === 'string')) {
    throw new Error('Antigravity import requires text content');
  }
  return parts.map(part => part.text).join('');
}

function toolResultText(parts) {
  if (!parts.some(part => part.kind === 'image')) return textOf(parts);
  const chunks = [];
  for (const part of parts) {
    if (part.kind === 'text' && typeof part.text === 'string') {
      if (part.text) chunks.push(part.text);
    } else if (part.kind === 'image') {
      chunks.push('[image omitted]');
    } else {
      throw new Error('Antigravity import requires text content');
    }
  }
  return chunks.join('\n');
}

function mediaOf(part) {
  const image = parseImageData(part.url);
  if (!image) throw new Error('Antigravity import requires base64 image data');
  return { mimeType: image.mimeType, inlineData: image.bytes };
}

function toolCall(entry) {
  const args = entry.arguments.encoding === 'text' ? { input: entry.arguments.value } : JSON.parse(entry.arguments.value);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected tool argument object');
  const name = entry.namespace && entry.namespace !== 'functions' ? entry.namespace + '.' + entry.name : entry.name;
  return { id: entry.callId, name, argumentsJson: JSON.stringify(args) };
}

export function planImport(history) {
  if (history?.scope !== 'request' || history.version !== 1) throw new Error('Expected active canonical history');
  const steps = [];
  const replay = [];
  const calls = new Map();
  const answered = new Set();
  let origin, assistantSpoke = false;
  function userMessage(parts) {
    const images = parts.filter(part => part.kind === 'image');
    const text = textOf(parts.filter(part => part.kind !== 'image'));
    if (!text && !images.length) throw new Error('Cannot replay an empty message');
    steps.push({ type: stepTypes.CORTEX_STEP_TYPE_USER_INPUT, status: done,
      userInput: { userResponse: text, items: text ? [{ text }] : [], media: images.map(mediaOf) } });
    // session/load replays no chunk for an image-only user step, and the assistant separator continues across it.
    if (text) {
      replay.push({ kind: 'user', text });
      assistantSpoke = false;
    }
  }
  function result(call, text, failed) {
    const args = JSON.parse(call.argumentsJson);
    steps.push({ type: stepTypes.CORTEX_STEP_TYPE_GENERIC, status: failed ? error : done, metadata: { toolCall: call },
      generic: { args: Object.entries(args).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) })),
        result: { result: text } } });
    replay.push({ kind: 'tool', id: call.id, name: call.name, args, status: failed ? 'failed' : 'completed', text });
    answered.add(call.id);
  }
  const resultIds = new Set(history.entries.filter(entry => entry.kind === 'tool_result').map(entry => entry.callId));
  for (const entry of history.entries) {
    if (entry.kind === 'origin') { origin = entry.provider; continue; }
    if (entry.kind === 'reasoning') continue;
    if (entry.kind === 'message') {
      if (!['user', 'assistant'].includes(entry.role)) throw new Error('Unsupported Antigravity message role: ' + entry.role);
      const ownRefusal = entry.role === 'assistant' && (entry.refusal?.provider ?? origin) === 'google';
      const parts = ownRefusal
        ? entry.content.map(part => part.kind === 'refusal' ? { kind: 'text', text: part.text } : part)
        : entry.content.filter(part => part.kind !== 'refusal');
      if (!ownRefusal && entry.role === 'assistant' &&
        ((!parts.length && parts.length !== entry.content.length) || (entry.refusal && parts.length === entry.content.length))) continue;
      if (entry.role === 'user') {
        userMessage(parts);
      } else {
        const text = textOf(parts);
        if (!text) throw new Error('Cannot replay an empty message');
        steps.push({ type: stepTypes.CORTEX_STEP_TYPE_PLANNER_RESPONSE, status: done, plannerResponse: { response: text } });
        // ACP separates successive assistant messages in a user turn with a blank line.
        replay.push({ kind: 'assistant', text: assistantSpoke ? '\n\n' + text : text });
        assistantSpoke = true;
      }
    } else if (entry.kind === 'goal_objective') {
      const hasText = entry.content.some(part => part.kind === 'text' && part.text);
      userMessage([{ kind: 'text', text: hasText ? 'Goal objective update:\n' : 'Goal objective update:' }, ...entry.content]);
    } else if (entry.kind === 'agent_message') {
      userMessage([{ kind: 'text', text: agentMessageText(entry.content) }]);
    } else if (entry.kind === 'tool_call') {
      const call = toolCall(entry);
      if (!call.id || !call.name || calls.has(call.id)) throw new Error('Invalid or duplicate tool call');
      calls.set(call.id, call);
      steps.push({ type: stepTypes.CORTEX_STEP_TYPE_PLANNER_RESPONSE, status: done, plannerResponse: { toolCalls: [call] } });
      if (!resultIds.has(call.id)) result(call, unknownOutcome, true);
    } else if (entry.kind === 'tool_result') {
      const call = calls.get(entry.callId);
      if (!call || answered.has(entry.callId)) throw new Error('Unpaired or duplicate tool result');
      const text = toolResultText(entry.content);
      result(call, entry.isError && !text ? unknownOutcome : text, entry.isError);
    } else throw new Error('Unsupported Antigravity import entry: ' + entry.kind);
  }
  return { steps, replay };
}
