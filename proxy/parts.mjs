import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function savePart(store, codec, provider, model, item, value) {
  if (!store || !item.id || !['message','custom_tool_call','function_call'].includes(item.type)) {
    throw new Error('Cannot persist opaque state without a model item and thread identity');
  }
  const address = createHash('sha256').update(JSON.stringify([store.identity, provider, model, item.id, item.call_id])).digest('hex');
  const dir = join(store.dir, 'parts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID());
  try {
    writeFileSync(tmp, codec.sealPart(value, address), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, join(dir, address));
  } finally { rmSync(tmp, { force: true }); }
  return { provider, model, address };
}

export function withProviderParts(history, dir, codec, provider, model) {
  if (!history.entries.some(entry => entry.continuation)) return history;
  return { ...history, entries: history.entries.map(entry => {
    if (!entry.continuation) return entry;
    const { continuation, ...portable } = entry;
    if (continuation.provider !== provider || continuation.model !== model) return portable;
    if (!/^[a-f0-9]{64}$/.test(continuation.address)) throw new Error('Invalid provider state address');
    const bytes = readFileSync(join(dir, 'parts', continuation.address), 'utf8');
    return { ...portable, continuation: codec.openPart(bytes, continuation.address) };
  }) };
}
