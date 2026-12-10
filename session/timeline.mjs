const outputLimit = 65536;
function boundedTool(item) {
  if (item.type === 'commandExecution' && item.aggregatedOutput?.length > outputLimit) {
    return { ...item, aggregatedOutput: item.aggregatedOutput.slice(0, outputLimit) + '\n[Tool output truncated in saved history.]' };
  }
  if (item.type !== 'dynamicToolCall' || !item.contentItems) return item;
  let remaining = outputLimit;
  const contentItems = [];
  for (const part of item.contentItems) {
    if (part.type === 'inputText' && part.text.length <= remaining) {
      contentItems.push(part);
      remaining -= part.text.length;
    } else {
      const prefix = part.type === 'inputText' ? part.text.slice(0, remaining) : '';
      contentItems.push({ type: 'inputText', text: prefix + '\n[Tool output truncated in saved history.]' });
      break;
    }
  }
  return { ...item, contentItems };
}

export function displayRecord(turn, model, warnings = []) {
  if (!['completed','interrupted','failed'].includes(turn.status) || !turn.id ||
    turn.items.some(item => !item.id) || new Set(turn.items.map(item => item.id)).size !== turn.items.length) {
    throw new Error('Invalid terminal Gemini turn');
  }
  return { model, warnings, turn: { ...turn, rootTurnId: turn.rootTurnId ?? turn.id, itemsView: 'full',
    durationMs: turn.durationMs ?? null, items: turn.items.map(boundedTool) } };
}

export function mergeTurns(native, segments, view) {
  const after = new Map();
  for (const segment of segments) {
    if (!segment.display?.length) continue;
    const anchor = segment.afterCodexTurnId ?? null;
    if (!after.has(anchor)) after.set(anchor, []);
    for (const { turn } of segment.display) {
      after.get(anchor).push(view === 'notLoaded' ? { ...turn, itemsView: view, items: [] } : { ...turn, itemsView: view });
    }
  }
  const turns = [...(after.get(null) ?? [])];
  after.delete(null);
  for (const turn of native) {
    turns.push(turn, ...(after.get(turn.id) ?? []));
    after.delete(turn.id);
  }
  if (after.size) throw new Error('Gemini display anchor is missing from the Codex thread');
  return turns;
}

export function itemEntries(turn) {
  return turn.items.map(item => ({ turnId: turn.id, item, startedAtMs: item.startedAtMs ?? null, completedAtMs: item.completedAtMs ?? null }));
}

export function historyPage(rows, kind, params) {
  const direction = params.sortDirection ?? (kind === 'turns' ? 'desc' : 'asc');
  const scope = JSON.stringify([params.threadId, kind, params.turnId ?? null]);
  const key = row => kind === 'turns' ? row.id : JSON.stringify([row.turnId, row.item.id]);
  const encode = (row, direction, inclusive) => Buffer.from(JSON.stringify([scope, key(row), direction, inclusive])).toString('base64url');
  const list = direction === 'desc' ? [...rows].reverse() : rows;
  let start = 0;
  if (params.cursor != null) {
    let anchor, inclusive;
    if (params.cursor.type === 'item' && kind === 'items' && params.turnId) {
      anchor = JSON.stringify([params.turnId, params.cursor.itemId]);
    } else {
      if (typeof params.cursor !== 'string') throw new Error('Invalid timeline cursor');
      const [savedScope, savedAnchor, savedDirection, include] = JSON.parse(Buffer.from(params.cursor, 'base64url').toString());
      if (savedScope !== scope || savedDirection !== direction) throw new Error('Timeline cursor does not match request');
      anchor = savedAnchor;
      inclusive = include;
    }
    const index = list.findIndex(row => key(row) === anchor);
    if (index < 0) throw new Error('Unknown timeline anchor');
    start = index + (inclusive ? 0 : 1);
  }
  const limit = params.limit ?? (kind === 'items' ? 100 : 50);
  if (!Number.isSafeInteger(limit) || limit < 1 || !['asc','desc'].includes(direction)) throw new Error('Invalid timeline page');
  const data = list.slice(start, start + limit);
  return { data, nextCursor: start + data.length < list.length ? encode(data.at(-1), direction, false) : null,
    backwardsCursor: data.length ? encode(data[0], direction === 'asc' ? 'desc' : 'asc', true) : null };
}
