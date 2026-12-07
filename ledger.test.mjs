import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromResponses, toAnthropic, toOpenAI } from './history.mjs';
import { itemKey, nextRecord, withOrigins } from './session/ledger.mjs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { changeHistory } from './session/ledger-events.mjs';
import { readLedger } from './session/ledger.mjs';
import { readState } from './session/sync.mjs';
import { trackedBody } from './session/response-stream.mjs';

test('duplicate reply text after compaction keeps the surviving item’s origin', () => {
  const input = [
    { type: 'reasoning', summary: [] },
    { id: 'msg_second', role: 'assistant', content: 'Done.' },
    { type: 'custom_tool_call', id: 'ctc_1', name: 'apply_patch', call_id: 'call_1', input: 'patch' },
    { type: 'custom_tool_call_output', call_id: 'call_1', output: 'ok' },
  ];
  const canonical = fromResponses(input);
  const first = nextRecord('', itemKey(canonical.entries[1]), 'msg_first', { provider: 'anthropic', turnId: 'first' }, { provider: 'anthropic' });
  const second = nextRecord(first.chain, first.key, 'msg_second', { provider: 'openai', turnId: 'second' });
  const tool = nextRecord(second.chain, itemKey(canonical.entries[2]), 'ctc_1', { provider: 'anthropic', turnId: 'third' });
  const annotated = withOrigins(canonical, [first, second, tool]);
  assert.deepEqual(annotated.entries.map(entry => entry.kind === 'origin' ? entry.provider : entry.kind),
    ['openai', 'reasoning', 'message', 'anthropic', 'tool_call', 'tool_result']);
  assert.deepEqual(toOpenAI(annotated).slice(1), toOpenAI(canonical).slice(1));
});

test('Claude projection removes only the typed refusal even without a ledger', () => {
  const input = [{ role: 'user', content: 'First' }, { type: 'reasoning', summary: [] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'Keep this.' }, { type: 'refusal', refusal: 'Private refusal' }] },
    { role: 'user', content: 'Second' }, { role: 'assistant', content: [{ type: 'refusal', refusal: 'Private refusal' }] }];
  const history = fromResponses(input);
  const messages = toAnthropic(history, { provider: 'anthropic', id: 'test' });
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(messages), /Keep this/);
  assert.doesNotMatch(JSON.stringify(messages), /Private refusal/);
  assert.deepEqual(toOpenAI(history)[2].content, input[2].content);
});

test('OpenAI streaming preserves split UTF-8 and captures a completed mixed item once', async () => {
  const item = { type: 'message', role: 'assistant', id: 'msg_one',
    content: [{ type: 'output_text', text: 'café' }, { type: 'refusal', refusal: 'décliné' }] };
  const events = [{ type: 'response.refusal.delta', delta: 'décliné' },
    { type: 'response.output_item.done', item }, { type: 'response.completed', response: { output: [item] } }];
  const bytes = Buffer.from(events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''));
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const saved = [];
  const frames = [];
  for await (const frame of trackedBody(new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    value => saved.push(value), () => {})) frames.push(frame);
  assert.deepEqual(saved, [item]);
  const mapped = frames.map(frame => JSON.parse(frame.split('\n').find(line => line.startsWith('data: ')).slice(6)));
  assert.equal(mapped[0].type, 'response.output_text.delta');
  assert.deepEqual(mapped[1].item.content.map(part => part.text), ['café', 'décliné']);
  assert.deepEqual(mapped[1].item, mapped[2].response.output[0]);
});

test('revert records all removed native turns when the boundary has no model output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'revert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const threadId = randomUUID(), beforeTurnId = randomUUID(), latest = randomUUID();
  await changeHistory(dir, 'thread/revert', { threadId, beforeTurnId }, async (method, params) => {
    if (method === 'thread/revert') return {thread:{id:threadId}};
    return params.cursor ? {data:[{id:beforeTurnId}]} : {data:[{id:latest}], nextCursor:'older'};
  });
  assert.deepEqual(readLedger(dir, threadId), [{kind:'revert', turnIds:[latest, beforeTurnId]}]);
});

test('fork and revert keep Gemini turns before the cut and remove the ones after it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cut-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [threadId, forkId, t1, t2, g0, g1, g2] = Array.from({ length: 7 }, () => randomUUID());
  const segment = (afterCodexTurnId, id) => ({ afterCodexTurnId, display: [{ model: 'gemini/x', turn: { id } }] });
  const state = () => ({ selection: { model: 'gemini/x' }, segments: [segment(null, g0), segment(t1, g1), segment(t2, g2)] });
  await writeFile(join(dir, threadId + '.json'), JSON.stringify(state()));
  const call = async (method, params) => {
    if (method === 'thread/fork') return { thread: { id: forkId, forkedFromId: threadId } };
    if (method === 'thread/revert') return { thread: { id: threadId } };
    return { data: [{ id: t2 }, { id: t1 }] };
  };
  const anchors = id => readState(dir, id).segments.map(segment => segment.afterCodexTurnId);

  await changeHistory(dir, 'thread/fork', { threadId, lastTurnId: t1 }, call);
  assert.deepEqual(anchors(forkId), [null]);
  assert.deepEqual(readLedger(dir, forkId), [{ kind: 'revert', turnIds: [t2, g1, g2] }]);

  // A helper fork (/side) removes the same turns but gets no Gemini state.
  const sideId = randomUUID();
  await changeHistory(dir, 'thread/fork', { threadId, lastTurnId: t1, ephemeral: true },
    async (method, params) => method === 'thread/fork' ? { thread: { id: sideId, forkedFromId: threadId } } : call(method, params));
  assert.deepEqual(readState(dir, sideId), { segments: [] });
  assert.deepEqual(readLedger(dir, sideId), [{ kind: 'revert', turnIds: [t2, g1, g2] }]);

  await assert.rejects(changeHistory(dir, 'thread/revert', { threadId, beforeTurnId: g1 }, call), { code: -32602 });
  await changeHistory(dir, 'thread/revert', { threadId, beforeTurnId: t2 }, call);
  assert.deepEqual(anchors(threadId), [null, t1]);
});
