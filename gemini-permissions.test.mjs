import { sharedGeminiRuntime } from './session/control.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { askQuestion, answerQuestion } from './session/questions.mjs';

test('a late allow after interrupt or reconnect cannot approve another ACP request', async () => {
  const pending = new Map(), sent = [];
  const ask = (requests, signal) => askQuestion(requests, message => sent.push(message), 'thread', 'turn', signal, 'reused-call-id',
    'Run the tool?', ['Deny once','Allow once']);
  const controller = new AbortController();
  const first = ask(pending, controller.signal);
  const old = sent[0].id;
  controller.abort();
  assert.equal(await first, undefined);
  assert.equal(sent.at(-1).params.requestId, old);
  for (const requests of [pending, new Map()]) {
    const next = ask(requests, new AbortController().signal);
    const current = sent.at(-1).id;
    assert.notEqual(old, current);
    assert.ok(answerQuestion(requests, { id: old, result: { answers: { choice: { answers: ['Allow once'] } } } }));
    assert.ok(requests.has(current));
    answerQuestion(requests, { id: current, result: { answers: { choice: { answers: ['Deny once'] } } } });
    assert.equal(await next, 'Deny once');
  }
});

test('resume replays streamed text and an outstanding approval before subsequent deltas', async () => {
  const shared = sharedGeminiRuntime('/unused');
  const threadId = 'thread', first = [], late = [];
  const send = m => late.push(m);
  shared.subscribe(threadId, m => first.push(m));
  const event = (method, params) => shared.publish({ method, params: { threadId, ...params } });
  const delta = text => event('item/agentMessage/delta', { itemId: 'reply', delta: text });
  event('turn/started', { turn: { id: 'turn' } });
  delta('before ');
  const answer = askQuestion(shared.questions, shared.publish, threadId, 'turn', new AbortController().signal,
    'tool', 'Allow write?', ['Allow once', 'Deny once']);
  const finish = shared.stageAttach(threadId, send);
  delta('during ');
  assert.deepEqual(late, []);
  shared.subscribe(threadId, send);
  finish(true);
  const question = late.find(m => m.method === 'item/tool/requestUserInput');
  const reply = { id: question.id, result: { answers: { choice: { answers: ['Allow once'] } } } };
  answerQuestion(shared.questions, reply);
  answerQuestion(shared.questions, reply);
  assert.equal(await answer, 'Allow once');
  delta('after');
  event('turn/completed', { turn: { id: 'turn' } });
  assert.deepEqual(late, first);
  assert.equal(late.filter(m => m.method === 'serverRequest/resolved').length, 1);
  assert.equal(late.map(m => m.params.delta).join(''), 'before during after');
});
