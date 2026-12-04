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
