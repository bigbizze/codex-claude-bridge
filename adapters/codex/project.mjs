import { createHash } from 'node:crypto';
import { toOpenAI } from '../../history.mjs';
import { statuses } from '../agy/descriptors.mjs';

const DEFAULT_TOOL_RESULT_CAP = 2000;
const TOOL_ARGUMENTS_CAP = 200;
const UNKNOWN_OUTCOME_GUIDANCE = 'Execution ended without confirmation. Verify the current state before retrying.';
const EMPTY_FAILURE_DETAIL = 'Tool reported failure without details.';

function toolResultCap(env = process.env) {
  const trimmed = String(env?.CODEX_GEMINI_TOOL_RESULT_CAP ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_TOOL_RESULT_CAP;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TOOL_RESULT_CAP;
}

function capPrefix(text, end) {
  const prefix = text.slice(0, end);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

function capArguments(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {});
  return text.length > TOOL_ARGUMENTS_CAP ? capPrefix(text, TOOL_ARGUMENTS_CAP) + '...' : text;
}

function capResult(text, cap) {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.75);
  const tail = cap - head;
  const prefix = capPrefix(text, head);
  const rawSuffix = text.slice(text.length - tail);
  const suffix = /^[\uDC00-\uDFFF]/.test(rawSuffix) ? rawSuffix.slice(1) : rawSuffix;
  const omitted = text.length - prefix.length - suffix.length;
  return `${prefix}[... ${omitted} characters omitted from Gemini tool output ...]${suffix}`;
}

function toolResultText(parts) {
  return parts.map(part => {
    if (part.kind !== 'text') throw new Error('Unsupported Gemini tool result content: ' + part.kind);
    return part.text ?? '';
  }).join('');
}

function classifyToolResult(result, sourceRows) {
  if (!result) {
    return { outcome: 'unknown', text: '', guidance: UNKNOWN_OUTCOME_GUIDANCE };
  }
  const fallbackText = toolResultText(result.content);
  const decodedGeneric = Number.isInteger(result.origin?.[0])
    ? sourceRows?.[result.origin[0]]?.decoded?.generic
    : null;
  const text = decodedGeneric && typeof decodedGeneric === 'object'
    ? (typeof decodedGeneric.result?.result === 'string' ? decodedGeneric.result.result : '')
    : fallbackText;
  if (result.status === statuses.CORTEX_STEP_STATUS_DONE) {
    return { outcome: 'ok', text, guidance: null };
  }
  if (result.status === statuses.CORTEX_STEP_STATUS_ERROR) {
    return { outcome: 'failed', text, guidance: null };
  }
  if (result.status != null) {
    return { outcome: 'unknown', text, guidance: UNKNOWN_OUTCOME_GUIDANCE };
  }
  return { outcome: result.isError ? 'failed' : 'ok', text, guidance: null };
}

function formatToolCallMessage(call, result, cap, sourceRows) {
  const args = capArguments(call.arguments?.value ?? '{}');
  const { outcome, text, guidance } = classifyToolResult(result, sourceRows);
  let body;
  if (outcome === 'unknown') {
    body = text ? `${guidance}\nOutput: ${capResult(text, cap)}` : guidance;
  } else if (outcome === 'failed') {
    body = text ? capResult(text, cap) : EMPTY_FAILURE_DETAIL;
  } else {
    body = capResult(text, cap);
  }
  return `[Gemini tool call: ${call.name}]\nArguments: ${args}\nResult (${outcome}): ${body}`;
}

export function toInjectItems(history, { env = process.env } = {}) {
  if (history.source.format !== 'agy-steps') throw new Error('Expected agy steps');
  const cap = toolResultCap(env);
  const sourceRows = history.source.value;
  const entries = [];
  const calls = new Map();
  const answered = new Set();
  for (const entry of history.entries) {
    if (['origin', 'artifact', 'reasoning'].includes(entry.kind)) continue;
    if (entry.kind === 'message') {
      const content = entry.content.filter(part => part.kind !== 'refusal');
      if (entry.role === 'assistant' && (!content.length || (entry.refusal && content.length === entry.content.length))) continue;
      entries.push({ ...entry, content, refusal: undefined });
    } else if (entry.kind === 'tool_call') {
      if (!entry.callId || calls.has(entry.callId)) throw new Error('Invalid or duplicate Gemini call ID');
      const message = {
        kind: 'message',
        role: 'assistant',
        content: [{ kind: 'text', text: formatToolCallMessage(entry, null, cap, sourceRows) }],
      };
      calls.set(entry.callId, { call: entry, message });
      entries.push(message);
    } else if (entry.kind === 'tool_result') {
      const pending = calls.get(entry.callId);
      if (!pending || answered.has(entry.callId)) throw new Error('Unpaired Gemini tool result');
      answered.add(entry.callId);
      pending.message.content = [{ kind: 'text', text: formatToolCallMessage(pending.call, entry, cap, sourceRows) }];
    } else throw new Error('Unsupported Gemini entry: ' + entry.kind);
  }
  return toOpenAI({ ...history, entries });
}

// Recovery compares user text, tool arguments and tool output too. The origin
// ledger has a different purpose and only identifies model-authored items.
export function syncKey(item) {
  let fields;
  const parts = content => content.map(part => {
    if (part.type === 'input_image' && typeof part.image_url === 'string') return [part.type, part.image_url];
    if (!['input_text', 'output_text'].includes(part.type) || typeof part.text !== 'string') throw new Error('Unexpected injected content');
    return [part.type, part.text];
  });
  switch (item.type) {
    case 'message': fields = [item.role, parts(item.content)]; break;
    case 'function_call': fields = [item.call_id, item.namespace ?? null, item.name, item.arguments]; break;
    case 'function_call_output': fields = [item.call_id, typeof item.output === 'string' ? item.output : parts(item.output)]; break;
    default: throw new Error('Unexpected rollout item during Gemini sync: ' + item.type);
  }
  return createHash('sha256').update(JSON.stringify([1, item.type, ...fields])).digest('hex');
}
