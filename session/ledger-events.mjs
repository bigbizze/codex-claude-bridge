import { appendRecord, copyLedger } from './ledger.mjs';
import { cutGeminiHistory, displaySegments } from './sync.mjs';

// Returns the turn IDs from the newest turn back to the cut turn, inclusive.
// A turn can have no model-authored items, so the cut comes from Codex's timeline.
async function turnsThrough(threadId, cutTurnId, call) {
  const turnIds = [];
  let cursor = null;
  const seen = new Set();
  do {
    const page = await call('thread/turns/list', { threadId, cursor, limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' });
    for (const turn of page.data) {
      turnIds.push(turn.id);
      if (turn.id === cutTurnId) return turnIds;
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('Codex repeated a history cursor');
    seen.add(cursor);
  } while (cursor);
  throw new Error('History boundary is missing from the Codex timeline');
}

export async function changeHistory(dir, method, params, call, onOpened) {
  const fork = method === 'thread/fork';
  const cutTurnId = fork ? params.lastTurnId ?? params.beforeTurnId : params.beforeTurnId;
  const geminiTurns = displaySegments(dir, params.threadId).flatMap(segment => segment.display.map(record => record.turn.id));
  if (geminiTurns.includes(cutTurnId)) {
    // Codex cannot cut inside the Gemini items injected after one native turn.
    // Code -32602 tells the TUI that history did not change.
    throw Object.assign(new Error('Rewind or fork from a Codex prompt. A Gemini prompt cannot be a cut point.'), { code: -32602 });
  }
  // Codex drops the Gemini items after the cut turn in every case. A fork
  // through lastTurnId keeps the cut turn itself.
  const cutAnchors = cutTurnId ? await turnsThrough(params.threadId, cutTurnId, call) : [];
  const removedNative = fork && params.lastTurnId ? cutAnchors.slice(0, -1) : cutAnchors;
  const result = await call(method, params);
  const source = fork ? result.thread.forkedFromId ?? params.threadId : params.threadId;
  const target = fork ? result.thread.id : params.threadId;
  if (fork) onOpened?.(target);
  if (fork) copyLedger(dir, source, target);
  const isHelper = thread => thread?.ephemeral || (thread?.threadSource && thread.threadSource !== 'user');
  const helper = fork && Boolean(isHelper(params) || isHelper(result.thread));
  const removedGemini = await cutGeminiHistory(dir, source, target, cutAnchors, helper,
    { deferGoalContinuation: Boolean(fork && params.deferGoalContinuation), cwd: result.thread.cwd });
  const turnIds = [...removedNative, ...removedGemini];
  if (turnIds.length) appendRecord(dir, target, { kind: 'revert', turnIds });
  return result;
}
