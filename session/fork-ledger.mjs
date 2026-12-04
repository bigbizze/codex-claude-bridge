import { open, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { copyLedger, validId } from './ledger.mjs';

export async function inheritLedger(dir, threadId, codexHome) {
  if (!validId(threadId) || existsSync(join(dir, threadId + '.ledger.jsonl')) || !existsSync(dir)) return;
  const sessions = join(codexHome, 'sessions');
  if (!existsSync(sessions)) return;
  const files = await readdir(sessions, { recursive: true, withFileTypes: true });
  const visited = new Set([threadId]);
  let id = threadId;
  for (;;) {
    const file = files.find(entry => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(id + '.jsonl'));
    if (!file) return;
    const handle = await open(join(file.parentPath, file.name));
    let parent;
    try {
      for await (const line of handle.readLines()) {
        const row = JSON.parse(line);
        if (row.type === 'session_meta' && row.payload.id === id) parent = row.payload.forked_from_id;
        break;
      }
    } finally { await handle.close(); }
    if (!validId(parent) || visited.has(parent)) return;
    if (existsSync(join(dir, parent + '.ledger.jsonl'))) {
      copyLedger(dir, parent, threadId);
      return;
    }
    visited.add(parent);
    id = parent;
  }
}
