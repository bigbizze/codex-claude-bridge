import { create, toBinary } from '@bufbuild/protobuf';
import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import schema from './schema.json' with { type: 'json' };
import { metadataSchema, stepSchema } from './descriptors.mjs';

export const conversations = home => join(home, '.gemini', 'antigravity-cli', 'conversations');
export function databasePath(home, id) {
  if (typeof id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) throw new Error('Invalid conversation UUID');
  return join(conversations(home), id + '.db');
}

function checkSchema(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const objects = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all().map(row => ({ ...row }));
  if (version !== schema.userVersion || !isDeepStrictEqual(objects, schema.objects)) throw new Error('Antigravity SQLite schema mismatch');
}

export async function snapshot(file, target) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { await backup(db, target); } finally { db.close(); }
  chmodSync(target, 0o600);
  const copy = new DatabaseSync(target);
  try { checkSchema(copy); copy.exec('PRAGMA journal_mode=DELETE'); } finally { copy.close(); }
}

export function readRows(file, id, fromStep = 0) {
  if (!Number.isSafeInteger(fromStep) || fromStep < 0) throw new Error('Invalid step offset');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    checkSchema(db);
    const meta = db.prepare('SELECT cascade_id FROM trajectory_meta').all();
    if (meta.length !== 1 || meta[0].cascade_id !== id) throw new Error('Antigravity conversation ID mismatch');
    const { size, end } = db.prepare('SELECT count(*) AS size, coalesce(max(idx) + 1, 0) AS end FROM steps').get();
    if (size !== end) throw new Error('Incomplete Antigravity step sequence');
    if (fromStep > size) throw new Error('Step offset exceeds trajectory length');
    const rows = db.prepare('SELECT idx, step_type, status, metadata, step_payload, step_format FROM steps WHERE idx >= ? ORDER BY idx').all(fromStep);
    if (rows.some(row => row.step_format !== 0)) throw new Error('Unsupported Antigravity step format');
    if (rows.some((row, offset) => row.idx !== fromStep + offset || !row.step_payload?.length)) throw new Error('Incomplete Antigravity step sequence');
    return rows;
  } finally { db.close(); }
}

export function writeConversation(home, template, steps, id = randomUUID()) {
  const target = databasePath(home, id);
  mkdirSync(conversations(home), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(conversations(home), '.bridge-'));
  const file = join(temp, 'pending');
  try {
    copyFileSync(template, file);
    chmodSync(file, 0o600);
    const db = new DatabaseSync(file);
    try {
      checkSchema(db);
      db.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
      for (const table of ['steps', 'gen_metadata', 'executor_metadata', 'parent_references', 'battle_mode_infos']) {
        if (db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) throw new Error('Antigravity template contains ' + table);
      }
      if (db.prepare('UPDATE trajectory_meta SET cascade_id=?,trajectory_id=?').run(id, randomUUID()).changes !== 1) throw new Error('Invalid trajectory template');
      db.exec('DELETE FROM trajectory_metadata_blob');
      const insert = db.prepare('INSERT INTO steps(idx,step_type,status,metadata,step_payload) VALUES(?,?,?,?,?)');
      steps.forEach((step, idx) => {
        const message = create(stepSchema, step);
        insert.run(idx, step.type, step.status, message.metadata ? toBinary(metadataSchema, message.metadata) : null, toBinary(stepSchema, message));
      });
      db.exec('COMMIT');
    } finally { db.close(); }
    linkSync(file, target);
    return { conversationId: id, importedStepCount: steps.length };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

// A forked Codex thread continues the Gemini conversation in its own copy.
export async function copyConversation(home, sourceId, id = randomUUID()) {
  if (process.env.CODEX_BRIDGE_AGY_IMPORT === '0') throw new Error('Antigravity import is off (CODEX_BRIDGE_AGY_IMPORT=0)');
  const target = databasePath(home, id);
  const temp = mkdtempSync(join(conversations(home), '.bridge-'));
  const file = join(temp, 'pending');
  try {
    await snapshot(databasePath(home, sourceId), file);
    const db = new DatabaseSync(file);
    try {
      db.exec('BEGIN IMMEDIATE');
      if (db.prepare('UPDATE trajectory_meta SET cascade_id=?,trajectory_id=? WHERE cascade_id=?').run(id, randomUUID(), sourceId).changes !== 1) {
        throw new Error('Antigravity conversation ID mismatch');
      }
      db.exec('DELETE FROM trajectory_metadata_blob; COMMIT');
    } finally { db.close(); }
    linkSync(file, target);
    return id;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
