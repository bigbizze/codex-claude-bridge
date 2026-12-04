import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { validId } from './ledger.mjs';

// The OS releases SQLite's exclusive writer lock on process exit.
export function acquireWriter(dir, threadId) {
  if (!validId(threadId)) throw new Error('Invalid Gemini thread ID');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, threadId + '.lock');
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    throw new Error('Cannot own Gemini thread ' + threadId + ': ' + error.message);
  }
}
