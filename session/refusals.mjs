import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromResponses } from '../history.mjs';
import { appendRecord, itemKey, nextRecord, readLedger, withOrigins } from './ledger.mjs';

function address(id, key) {
  return createHash('sha256').update(JSON.stringify([id, key])).digest('hex');
}

export function visibleMessage(item) {
  if (item?.type !== 'message' || !Array.isArray(item.content) || !item.content.some(part => part.type === 'refusal')) return item;
  return { ...item, content: item.content.map(part => part.type === 'refusal'
    ? { type: 'output_text', text: part.refusal, annotations: [] } : part) };
}

export function openHistory(dir, identity, warn) {
  if (!dir || !identity) return;
  let records;
  try { records = readLedger(dir, identity.threadId); }
  catch { warn('Cannot read the origin ledger.'); return; }
  const chain = records.findLast(record => record.kind === 'item')?.chain;
  const payloads = join(dir, 'refusals');
  return { dir, identity, records, chain, payloads, warn };
}

export function projectHistory(history, state) {
  if (!state) return history;
  const { records, payloads, warn } = state;
  const marked = withOrigins(history, records);
  return { ...marked, entries: marked.entries.map(entry => {
    if (entry.kind !== 'message' || !entry.refusal?.sourceThreadId) return entry;
    const id = history.source.value[entry.origin[0]]?.id;
    if (!id) return entry;
    const path = join(payloads, address(entry.refusal.sourceThreadId + ':' + id, itemKey(entry)) + '.json');
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved.provider === 'anthropic') return { ...entry, refusal: { provider: 'anthropic' } };
      const restored = fromResponses([{ type: 'message', role: 'assistant', content: saved.content }]).entries[0];
      return { ...entry, content: restored.content, refusal: restored.refusal };
    } catch (error) { if (error.code !== 'ENOENT') warn('Cannot read a captured refusal.'); return entry; }
  }) };
}

export function recordOutput(state, item, model, provider, explanation, continuation) {
  if (!state || !['message', 'custom_tool_call', 'function_call'].includes(item?.type)) return state;
  const { records, chain, payloads, dir, identity, warn } = state;
  try {
    const visible = visibleMessage(item);
    const key = itemKey(fromResponses([visible]).entries[0]);
    if (!key) return state;
    const refusal = explanation || visible !== item ? { provider, sourceThreadId: identity.threadId } : undefined;
    if (refusal && item.id) {
      mkdirSync(payloads, { recursive: true, mode: 0o700 });
      const target = join(payloads, address(identity.threadId + ':' + item.id, key) + '.json');
      const pending = join(payloads, randomUUID() + '.tmp');
      try {
        writeFileSync(pending, JSON.stringify({ provider, content: item.content, explanation }), { flag: 'wx', mode: 0o600 });
        renameSync(pending, target);
      } finally { rmSync(pending, { force: true }); }
    }
    const prior = records.findLast(record => record.kind === 'item' && record.itemId === item.id &&
      record.key === key && record.turnId === identity.turnId);
    if (prior && item.id) {
      if (refusal && !prior.refusal) appendRecord(dir, identity.threadId, { kind: 'refusal', chain: prior.chain, refusal });
      return state;
    }
    const record = nextRecord(chain, key, item.id, { provider, model, turnId: identity.turnId }, refusal);
    if (continuation) record.continuation = continuation;
    appendRecord(dir, identity.threadId, record);
    return { ...state, records: [...records, record], chain: record.chain };
  } catch { warn('Cannot save an origin record.'); return state; }
}
