import test from 'node:test';
import assert from 'node:assert/strict';
import { appendUserMessage, applyUpdate, beginTurn, endTurn } from './adapters/agy/events.mjs';
import { displayRecord } from './session/timeline.mjs';

const run = { toolCallId: 'c1', name: 'run_command', kind: 'execute', title: 'git status -sb',
  rawInput: { CommandLine: 'git status -sb', WaitMsBeforeAsync: 10000, toolSummary: 'Check status' } };

test('agy shell and read calls become command items with their command and output', () => {
  let turn = beginTurn('t', [], 'u', 0);
  turn = applyUpdate(turn, { sessionUpdate: 'tool_call', status: 'in_progress', ...run }, 'x', 1, '/repo').turn;
  const done = applyUpdate(turn, { sessionUpdate: 'tool_call_update', status: 'failed', ...run,
    rawOutput: { output: 'fatal: not a git repository', exit_code: 128 },
    content: [{ type: 'content', content: { type: 'text', text: 'fatal: not a git repository' } }] }, 'x', 5, '/repo');
  const item = done.turn.items[1];
  assert.equal(item.type, 'commandExecution');
  assert.equal(item.command, 'git status -sb');
  assert.equal(item.cwd, '/repo');
  assert.equal(item.status, 'failed');
  assert.equal(item.exitCode, 128);
  assert.equal(item.aggregatedOutput, 'fatal: not a git repository');
  assert.equal(done.events.at(-1).method, 'item/completed');

  const read = applyUpdate(done.turn, { sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'read_file', kind: 'read',
    status: 'in_progress', rawInput: { Path: '/repo/src/a.ts' } }, 'y', 6, '/repo').turn.items[2];
  assert.deepEqual(read.commandActions, [{ type: 'read', command: 'read /repo/src/a.ts', name: 'a.ts', path: '/repo/src/a.ts' }]);

  const ended = endTurn(applyUpdate(done.turn, { sessionUpdate: 'tool_call', toolCallId: 'c3', name: 'update_steps', kind: 'other',
    status: 'in_progress', rawInput: {} }, 'z', 7, '/repo').turn, 'interrupted', undefined, 8).turn;
  assert.equal(ended.items[2].type, 'dynamicToolCall');
  assert.equal(ended.items[2].status, 'failed');

  const openCmd = applyUpdate(done.turn, { sessionUpdate: 'tool_call', toolCallId: 'c4', kind: 'execute', status: 'in_progress',
    rawInput: { CommandLine: 'sleep 9' } }, 'w', 7).turn;
  assert.equal(openCmd.items[2].cwd, '');
  const stoppedCmd = endTurn(openCmd, 'interrupted', undefined, 8);
  assert.equal(stoppedCmd.turn.items[2].type, 'commandExecution');
  assert.equal(stoppedCmd.turn.items[2].status, 'failed');
  assert.equal(stoppedCmd.turn.items[2].aggregatedOutput, 'The tool outcome is unknown.');
  assert.equal(stoppedCmd.events.at(-1).method, 'item/completed');

  const huge = { ...done.turn, status: 'completed', items: [{ ...item, aggregatedOutput: 'x'.repeat(70000) }] };
  const saved = displayRecord(huge, 'gemini/gemini-4-neon').turn;
  assert.ok(saved.items[0].aggregatedOutput.length < 66000);
  assert.ok(saved.items[0].aggregatedOutput.endsWith('\n[Tool output truncated in saved history.]'));
});

test('appendUserMessage closes an open agentMessage and echoes clientId on the new userMessage', () => {
  let turn = beginTurn('t1', [{ type: 'text', text: 'first' }], 'u1', 10, 'c0');
  turn = applyUpdate(turn, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } }, 'a1', 20).turn;

  const firstSteer = appendUserMessage(turn, [{ type: 'text', text: 'steer 1' }], 'u2', 30, 'c1');
  assert.deepEqual(firstSteer.events.map(e => [e.method, e.params.item.id, e.params.item.clientId ?? null]), [
    ['item/completed', 'a1', null],
    ['item/started', 'u2', 'c1'],
    ['item/completed', 'u2', 'c1'],
  ]);
  assert.equal(firstSteer.turn.items[1].completedAtMs, 30);
  assert.deepEqual(firstSteer.turn.items[2], {
    type: 'userMessage',
    id: 'u2',
    clientId: 'c1',
    content: [{ type: 'text', text: 'steer 1' }],
    startedAtMs: 30,
    completedAtMs: 30,
  });

  const secondSteer = appendUserMessage(firstSteer.turn, [{ type: 'text', text: 'steer 2' }], 'u3', 40);
  assert.deepEqual(secondSteer.events.map(e => [e.method, e.params.item.id, e.params.item.clientId]), [
    ['item/started', 'u3', null],
    ['item/completed', 'u3', null],
  ]);
});
