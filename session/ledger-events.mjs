import { appendRecord, copyLedger } from './ledger.mjs';

export async function changeHistory(dir, method, params, call) {
  if (method === 'thread/fork') {
    const result = await call(method, params);
    copyLedger(dir, result.thread.forkedFromId ?? params.threadId, result.thread.id);
    return result;
  }

  // A turn can have no model-authored items. Find the cut in Codex's timeline.
  const removed = [];
  let cursor = null;
  const seen = new Set();
  do {
    const page = await call('thread/turns/list', { threadId: params.threadId, cursor,
      limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' });
    for (const turn of page.data) {
      removed.push(turn.id);
      if (turn.id === params.beforeTurnId) {
        const result = await call(method, params);
        appendRecord(dir, params.threadId, { kind: 'revert', turnIds: removed });
        return result;
      }
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('Codex repeated a history cursor');
    seen.add(cursor);
  } while (cursor);
  throw new Error('Revert boundary is missing from the Codex timeline');
}
