import { createHash } from 'node:crypto';
import { toOpenAI } from '../../history.mjs';
import { unknownOutcome } from '../agy/import.mjs';

export function toInjectItems(history) {
  if (history.source.format !== 'agy-steps') throw new Error('Expected agy steps');
  const entries = [];
  const calls = new Set();
  const results = new Set(history.entries.filter(e => e.kind === 'tool_result').map(e => e.callId));
  const answered = new Set();
  for (const entry of history.entries) {
    if (['origin', 'artifact', 'reasoning'].includes(entry.kind)) continue;
    if (entry.kind === 'message') {
      const content = entry.content.filter(part => part.kind !== 'refusal');
      if (entry.role === 'assistant' && (!content.length || (entry.refusal && content.length === entry.content.length))) continue;
      entries.push({ ...entry, content, refusal: undefined });
    } else if (entry.kind === 'tool_call') {
      if (!entry.callId || calls.has(entry.callId)) throw new Error('Invalid or duplicate Gemini call ID');
      calls.add(entry.callId);
      entries.push(entry);
      if (!results.has(entry.callId)) entries.push({ kind: 'tool_result', callId: entry.callId,
        toolKind: 'function', isError: true, content: [{ kind: 'text', text: unknownOutcome }] });
    } else if (entry.kind === 'tool_result') {
      if (!calls.has(entry.callId) || answered.has(entry.callId)) throw new Error('Unpaired Gemini tool result');
      answered.add(entry.callId);
      entries.push(entry);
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
