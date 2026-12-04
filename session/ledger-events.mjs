import { activeRecords, appendRecord, copyLedger, readLedger } from './ledger.mjs';

export function trackHistoryRequest(pending, line) {
  if (!line.includes('thread/fork') && !line.includes('thread/revert')) return;
  const { method, id, params } = JSON.parse(line);
  if (method === 'thread/fork' || method === 'thread/revert') pending.set(id, { method, params });
}

export function confirmHistoryChange(dir, pending, line) {
  if (!pending.size) return;
  const message = JSON.parse(line);
  if (message.method) return;
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  const thread = message.result?.thread;
  if (!thread) return;
  try {
    if (request.method === 'thread/fork') {
      copyLedger(dir, thread.forkedFromId ?? request.params.threadId, thread.id);
      return;
    }
    const records = activeRecords(readLedger(dir, thread.id));
    const first = records.findIndex(record => record.turnId === request.params.beforeTurnId);
    if (first >= 0) appendRecord(dir, thread.id, { kind: 'revert',
      turnIds: [...new Set(records.slice(first).map(record => record.turnId))] });
  } catch { console.error('Could not update origin history for ' + request.method); }
}
