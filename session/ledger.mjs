import { createHash } from 'node:crypto';
import { appendFileSync, constants, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const validId = value => typeof value === 'string' && uuid.test(value);

export function requestOrigin(request, headers) {
  try {
    const meta = JSON.parse(request.client_metadata?.['x-codex-turn-metadata'] ?? headers['x-codex-turn-metadata']);
    if (validId(meta.thread_id) && validId(meta.turn_id)) return { threadId: meta.thread_id, turnId: meta.turn_id };
  } catch {}
}

export function itemKey(entry) {
  if (entry.kind === 'message' && entry.role === 'assistant') {
    const text = entry.content.filter(part => part.kind === 'text').map(part => part.text).join('');
    return digest(JSON.stringify(['v1', 'message', 'assistant', text]));
  }
  if (entry.kind === 'tool_call') return digest(JSON.stringify(['v1', 'tool_call', entry.callId, entry.name]));
}

function ledgerPath(dir, id) {
  if (!validId(id)) throw new Error('Invalid ledger thread ID');
  return join(dir, id + '.ledger.jsonl');
}

export function readLedger(dir, id) {
  try {
    const records = readFileSync(ledgerPath(dir, id), 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
    for (const record of records) {
      if (record?.kind === 'item' && typeof record.key === 'string' && typeof record.chain === 'string' &&
        validId(record.turnId) && typeof record.provider === 'string') continue;
      if (record?.kind === 'refusal' && record.refusal?.provider && record.chain) continue;
      if (record?.kind === 'revert' && Array.isArray(record.turnIds)) continue;
      throw new Error('Invalid origin record');
    }
    return records;
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function appendRecord(dir, id, record) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(ledgerPath(dir, id), JSON.stringify(record) + '\n', { mode: 0o600, flush: Boolean(record.batch) });
}

export function copyLedger(dir, source, target) {
  try { copyFileSync(ledgerPath(dir, source), ledgerPath(dir, target), constants.COPYFILE_EXCL); }
  catch (error) { if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error; }
}

export function activeRecords(records) {
  const reverted = new Set(records.filter(record => record.kind === 'revert').flatMap(record => record.turnIds));
  const refused = new Map(records.filter(record => record.kind === 'refusal').map(record => [record.chain, record.refusal]));
  return records.filter(record => record.kind === 'item' && !reverted.has(record.turnId))
    .map(record => refused.has(record.chain) ? { ...record, refusal: refused.get(record.chain) } : record);
}

// The chain of the newest item that a revert has not removed.
export function ledgerRevision(dir, id) {
  return activeRecords(readLedger(dir, id)).at(-1)?.chain ?? null;
}

export function nextRecord(previousChain, key, itemId, origin, refusal) {
  return { kind: 'item', key, chain: digest((previousChain || '') + key), itemId, ...origin, refusal };
}

export function withOrigins(history, records) {
  const active = activeRecords(records);
  const positions = new Map();
  active.forEach((record, index) => {
    if (!positions.has(record.key)) positions.set(record.key, []);
    positions.get(record.key).push(index);
  });
  const calls = new Map();
  let cursor = 0;
  const origins = history.entries.map(entry => {
    if (entry.kind === 'tool_result') return calls.get(entry.callId);
    const key = itemKey(entry);
    if (!key) return;
    const id = history.source.value[entry.origin[0]]?.id;
    const index = positions.get(key)?.find(position => position >= cursor &&
      (!id || !active[position].itemId || active[position].itemId === id));
    const origin = active[index] ?? { provider: entry.refusal?.provider ?? 'unknown' };
    if (index !== undefined) cursor = index + 1;
    if (entry.kind === 'tool_call') calls.set(entry.callId, origin);
    return origin;
  });
  let following;
  for (let index = origins.length - 1; index >= 0; index--) {
    const entry = history.entries[index];
    if (entry.kind === 'reasoning') origins[index] = following ?? { provider: 'unknown' };
    else if (entry.kind === 'tool_call' || (entry.kind === 'message' && entry.role === 'assistant')) following = origins[index];
    else if (entry.kind !== 'tool_result') following = undefined;
  }
  const entries = [];
  let previous;
  history.entries.forEach((entry, index) => {
    const record = origins[index];
    if (record && (!previous || ['provider','model','turnId'].some(field => previous[field] !== record[field]))) {
      entries.push({ kind: 'origin', provider: record.provider, model: record.model, turnId: record.turnId });
    }
    const continuation = entry.kind !== 'tool_result' && entry.kind !== 'reasoning' && record?.continuation;
    entries.push(record?.refusal || continuation ? { ...entry, ...(record.refusal && { refusal: record.refusal }),
      ...(continuation && { continuation }) } : entry);
    previous = record;
  });
  return { ...history, entries };
}
