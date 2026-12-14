import { createHash } from 'node:crypto';
import { toOpenAI } from '../../history.mjs';
import { unknownOutcome } from '../agy/import.mjs';

const DEFAULT_TOOL_RESULT_CAP = 2000;
const TOOL_ARGUMENTS_CAP = 200;

export function toolResultCap(env = process.env) {
  const raw = env?.CODEX_GEMINI_TOOL_RESULT_CAP;
  if (raw === undefined || raw === null) return DEFAULT_TOOL_RESULT_CAP;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_TOOL_RESULT_CAP;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TOOL_RESULT_CAP;
}

function capArguments(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {});
  return text.length > TOOL_ARGUMENTS_CAP ? text.slice(0, TOOL_ARGUMENTS_CAP) + '...' : text;
}

function capResult(text, cap) {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.75);
  const tail = cap - head;
  const omitted = text.length - cap;
  const prefix = head > 0 ? text.slice(0, head) : '';
  const suffix = tail > 0 ? text.slice(text.length - tail) : '';
  return `${prefix}[... ${omitted} characters omitted from Gemini tool output ...]${suffix}`;
}

function toolResultText(parts) {
  if (!Array.isArray(parts)) return '';
  if (parts.every(part => part.kind === 'text')) return parts.map(part => part.text ?? '').join('');
  return parts.map(part => {
    if (part.kind === 'text') return part.text ?? '';
    if (part.kind === 'image') return '[image omitted]';
    throw new Error('Unsupported Gemini tool result content: ' + part.kind);
  }).filter(Boolean).join('\n');
}

function formatToolCallMessage(call, result, cap) {
  const args = capArguments(call.arguments?.value ?? '{}');
  const status = !result || result.isError ? 'failed' : 'ok';
  const rawResult = result ? toolResultText(result.content) : unknownOutcome;
  const body = capResult(rawResult, cap);
  return `[Gemini tool call: ${call.name}]\nArguments: ${args}\nResult (${status}): ${body}`;
}

export function toInjectItems(history, { env = process.env, resultCap } = {}) {
  if (history.source.format !== 'agy-steps') throw new Error('Expected agy steps');
  const cap = resultCap === undefined
    ? toolResultCap(env)
    : (Number.isSafeInteger(resultCap) && resultCap > 0 ? resultCap : DEFAULT_TOOL_RESULT_CAP);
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
        content: [{ kind: 'text', text: formatToolCallMessage(entry, null, cap) }],
      };
      calls.set(entry.callId, { call: entry, message });
      entries.push(message);
    } else if (entry.kind === 'tool_result') {
      const pending = calls.get(entry.callId);
      if (!pending || answered.has(entry.callId)) throw new Error('Unpaired Gemini tool result');
      answered.add(entry.callId);
      pending.message.content = [{ kind: 'text', text: formatToolCallMessage(pending.call, entry, cap) }];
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
