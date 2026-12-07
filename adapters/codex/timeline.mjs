import { displaySegments } from '../../session/sync.mjs';
import { validId } from '../../session/ledger.mjs';
import { historyPage, itemEntries, mergeTurns } from '../../session/timeline.mjs';

async function collect(call, method, params) {
  const rows = [], seen = new Set();
  let cursor = null;
  do {
    const page = await call(method, { ...params, sortDirection: 'asc', limit: 100, cursor });
    rows.push(...page.data);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('Codex repeated a history cursor');
    seen.add(cursor);
  } while (cursor);
  return rows;
}

function latest(thread, turns, records) {
  const record = records.get(turns.at(-1)?.id);
  if (!record) return thread;
  const prompt = record.turn.items.find(item => item.type === 'userMessage');
  const preview = prompt?.content.filter(part => part.type === 'text').map(part => part.text).join('');
  return { ...thread, preview: preview || thread.preview, model: record.model, modelProvider: 'antigravity',
    updatedAt: Math.max(thread.updatedAt, record.turn.completedAt ?? 0) };
}

const readMethods = new Set(['thread/turns/list','thread/items/list','thread/items/read','thread/read','thread/resume']);

export function timelineRequest(dir, method, params, call, onResume) {
  if (!readMethods.has(method) || !validId(params?.threadId)) return;
  const segments = displaySegments(dir, params.threadId);
  if (!segments.length) return;
  const records = new Map(segments.flatMap(segment => segment.display.map(record => [record.turn.id, record])));
  if (params.turnId && !records.has(params.turnId)) return;
  return readTimeline(method, params, call, segments, records, onResume);
}

async function readTimeline(method, params, call, segments, records, onResume) {
  const { threadId } = params;
  const merged = async view => mergeTurns(await collect(call, 'thread/turns/list', { threadId, itemsView: view }), segments, view);
  async function allItems(turns) {
    const native = await collect(call, 'thread/items/list', { threadId });
    const grouped = Map.groupBy(native, entry => entry.turnId);
    return turns.flatMap(turn => records.has(turn.id) ? itemEntries(records.get(turn.id).turn) : grouped.get(turn.id) ?? []);
  }
  if (method === 'thread/turns/list') return historyPage(await merged(params.itemsView ?? 'summary'), 'turns', params);
  if (method === 'thread/items/list' || method === 'thread/items/read') {
    const entries = params.turnId ? itemEntries(records.get(params.turnId).turn) : await allItems(await merged('notLoaded'));
    if (method === 'thread/items/list') return historyPage(entries, 'items', params);
    if (!Array.isArray(params.itemIds) || !params.itemIds.length || params.itemIds.length > 100) throw new Error('Expected 1 to 100 item IDs');
    const ids = new Set(params.itemIds);
    return { data: entries.filter(entry => ids.has(entry.item.id)) };
  }
  const base = await call(method, params);
  if (method === 'thread/resume') await onResume(base.thread);
  const hydrate = method === 'thread/read' ? params.includeTurns : !params.excludeTurns;
  const turns = await merged(hydrate ? 'full' : 'notLoaded');
  const result = { ...base, thread: { ...latest(base.thread, turns, records), turns: hydrate ? turns : [] } };
  if (method === 'thread/read') return result;
  const p = params.initialTurnsPage;
  if (p) result.initialTurnsPage = historyPage(await merged(p.itemsView ?? 'summary'), 'turns', { threadId, ...p });
  return { ...result, ...backwardsCursors(threadId, turns, await allItems(turns)) };
}

// Both cursors include the newest row on a descending read.
function backwardsCursors(threadId, turns, items) {
  return { turnsBackwardsCursor: historyPage(turns.slice(-1), 'turns', { threadId, sortDirection: 'asc' }).backwardsCursor,
    itemsBackwardsCursor: historyPage(items.slice(-1), 'items', { threadId, sortDirection: 'asc' }).backwardsCursor };
}

// After a revert the TUI pages the merged timeline from the reply's cursors.
export async function revertedTimeline(dir, threadId, base, call) {
  const segments = displaySegments(dir, threadId);
  if (!segments.length) return base;
  const records = new Map(segments.flatMap(segment => segment.display.map(record => [record.turn.id, record])));
  const turns = mergeTurns(await collect(call, 'thread/turns/list', { threadId, itemsView: 'notLoaded' }), segments, 'notLoaded');
  const grouped = Map.groupBy(await collect(call, 'thread/items/list', { threadId }), entry => entry.turnId);
  const items = turns.flatMap(turn => records.has(turn.id) ? itemEntries(records.get(turn.id).turn) : grouped.get(turn.id) ?? []);
  return { ...base, ...backwardsCursors(threadId, turns, items) };
}

export async function pickerPage(dir, page, call) {
  const data = await Promise.all(page.data.map(async thread => {
    if (!validId(thread.id)) return thread;
    const segments = displaySegments(dir, thread.id);
    if (!segments.length) return thread;
    const records = new Map(segments.flatMap(segment => segment.display.map(record => [record.turn.id, record])));
    const native = await call('thread/turns/list', { threadId: thread.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    const anchor = native.data[0]?.id ?? null;
    const segment = segments.findLast(segment => (segment.afterCodexTurnId ?? null) === anchor);
    return segment ? latest(thread, [segment.display.at(-1).turn], records) : thread;
  }));
  return { ...page, data };
}
