import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { create, toBinary } from '@bufbuild/protobuf';
import { fromResponses } from './history.mjs';
import { stepSchema, stepTypes, statuses } from './adapters/agy/descriptors.mjs';
import { fromAgyRows } from './adapters/agy/export.mjs';
import { planImport, unknownOutcome } from './adapters/agy/import.mjs';
import { syncKey, toInjectItems } from './adapters/codex/project.mjs';
import { importableConversation } from './session/gemini-turn.mjs';
import { planInjectBatches } from './session/gemini-goal.mjs';
import { createCodec, translate } from './proxy/bridge.mjs';

const UNKNOWN_GUIDANCE = 'Execution ended without confirmation. Verify the current state before retrying.';

const text = value => [{ kind: 'text', text: value }];
const agyHistory = entries => ({
  version: 1,
  scope: 'request',
  source: { format: 'agy-steps', value: entries.map((_entry, idx) => ({ idx })) },
  entries,
});
const toolCall = (callId, name, argsValue = '{}', stepIndex) => ({
  kind: 'tool_call',
  ...(stepIndex !== undefined ? { stepIndex } : {}),
  callId,
  name,
  namespace: null,
  arguments: { encoding: 'json', value: argsValue },
});
const toolResult = (callId, body, { isError = false, stepIndex, status } = {}) => ({
  kind: 'tool_result',
  ...(stepIndex !== undefined ? { stepIndex } : {}),
  ...(status !== undefined ? { status } : {}),
  callId,
  toolKind: 'function',
  isError,
  content: text(body),
});

const claudeModel = {
  id: 'claude-test',
  name: 'Test Claude',
  provider: 'anthropic',
  api: 'anthropic-messages',
  reasoning: true,
  input: ['text', 'image'],
  contextWindow: 1000000,
  maxTokens: 64000,
};

test('toInjectItems renders paired, failed, unpaired, and parallel agy tool calls as assistant text in order', () => {
  const longArgs = JSON.stringify({ Path: 'src/app.mjs', Content: 'a'.repeat(250) });
  const longUser = 'u'.repeat(3000);
  const longAssistant = 'a'.repeat(3000);
  const history = agyHistory([
    { kind: 'message', role: 'user', content: text(longUser) },
    toolCall('c1', 'run_command', '{"CommandLine":"npm test"}'),
    toolResult('c1', 'all green'),
    toolCall('c2', 'run_command', '{"CommandLine":"false"}'),
    toolResult('c2', 'exit code 1', { isError: true }),
    toolCall('c3', 'write_file', longArgs),
    toolCall('p1', 'read_file', '{"Path":"first.txt"}'),
    toolCall('p2', 'read_file', '{"Path":"second.txt"}'),
    toolResult('p2', 'second body'),
    toolResult('p1', 'first body'),
    { kind: 'message', role: 'assistant', content: text(longAssistant) },
  ]);

  const items = toInjectItems(history);
  assert.equal(items.some(item => item.type === 'function_call' || item.type === 'function_call_output'), false);
  assert.deepEqual(items.map(item => [item.type, item.role]), [
    ['message', 'user'],
    ['message', 'assistant'],
    ['message', 'assistant'],
    ['message', 'assistant'],
    ['message', 'assistant'],
    ['message', 'assistant'],
    ['message', 'assistant'],
  ]);

  assert.equal(items[0].content[0].text, longUser);
  assert.equal(
    items[1].content[0].text,
    '[Gemini tool call: run_command]\nArguments: {"CommandLine":"npm test"}\nResult (ok): all green',
  );
  assert.equal(
    items[2].content[0].text,
    '[Gemini tool call: run_command]\nArguments: {"CommandLine":"false"}\nResult (failed): exit code 1',
  );
  assert.equal(
    items[3].content[0].text,
    `[Gemini tool call: write_file]\nArguments: ${longArgs.slice(0, 200)}...\nResult (unknown): ${UNKNOWN_GUIDANCE}`,
  );
  assert.equal(
    items[4].content[0].text,
    '[Gemini tool call: read_file]\nArguments: {"Path":"first.txt"}\nResult (ok): first body',
  );
  assert.equal(
    items[5].content[0].text,
    '[Gemini tool call: read_file]\nArguments: {"Path":"second.txt"}\nResult (ok): second body',
  );
  assert.equal(items[6].content[0].text, longAssistant);

  const keys = items.map(syncKey);
  assert.equal(new Set(keys).size, items.length);
});

test('toInjectItems preserves duplicate call ID and unpaired result validation errors', () => {
  assert.throws(
    () => toInjectItems(agyHistory([
      toolCall('dup', 'read_file'),
      toolCall('dup', 'read_file'),
    ])),
    /Invalid or duplicate Gemini call ID/,
  );
  assert.throws(
    () => toInjectItems(agyHistory([
      toolResult('missing', 'orphan'),
    ])),
    /Unpaired Gemini tool result/,
  );
  assert.throws(
    () => toInjectItems(agyHistory([
      toolCall('c1', 'read_file'),
      toolResult('c1', 'first'),
      toolResult('c1', 'second'),
    ])),
    /Unpaired Gemini tool result/,
  );
});

test('Gemini -> Claude -> Gemini re-import and Gemini-first Claude translate accept text-form tool calls', () => {
  const fixture = agyHistory([
    { kind: 'message', role: 'user', content: text('Check the build and inspect logs') },
    toolCall('c1', 'run_command', '{"CommandLine":"npm test"}'),
    toolResult('c1', '10 passing'),
    toolCall('c2', 'write_file', '{"Path":"notes.txt","Content":"ok"}'),
    { kind: 'message', role: 'assistant', content: text('Tests passed.') },
  ]);

  const injected = toInjectItems(fixture);
  const canonical = fromResponses(injected);

  const plan = planImport(importableConversation(canonical, []));
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.replay.filter(event => event.kind === 'tool').length, 0);

  const codec = createCodec(randomBytes(32));
  const { context } = translate(
    {
      model: 'anthropic/claude-test',
      tools: [{ type: 'function', name: 'exec_command', description: 'Run shell command', parameters: { type: 'object' } }],
    },
    claudeModel,
    codec,
    canonical,
  );
  assert.equal(context.messages[0].role, 'user');
  for (const message of context.messages) {
    assert.notEqual(message.role, 'toolResult');
    assert.equal(message.content.some(block => block.type === 'toolCall'), false);
  }
});

test('toInjectItems caps large tool results with head/tail marker, honors CODEX_GEMINI_TOOL_RESULT_CAP, preserves surrogate pairs, and sizes planInjectBatches from capped output', () => {
  const bigResult = Array.from({ length: 50000 }, (_, i) => String(i % 10)).join('');

  const [cappedItem] = toInjectItems(agyHistory([
    toolCall('c1', 'run_command', '{"CommandLine":"cat big.log"}'),
    toolResult('c1', bigResult),
  ]), { env: {} });
  const expectedDefault = `[Gemini tool call: run_command]\nArguments: {"CommandLine":"cat big.log"}\nResult (ok): ${bigResult.slice(0, 1500)}[... 48000 characters omitted from Gemini tool output ...]${bigResult.slice(-500)}`;
  assert.equal(cappedItem.content[0].text, expectedDefault);

  const customResult = 'H'.repeat(75) + 'M'.repeat(400) + 'T'.repeat(25);
  const [customItem] = toInjectItems(agyHistory([
    toolCall('c3', 'read_file', '{"Path":"file.txt"}'),
    toolResult('c3', customResult),
  ]), { env: { CODEX_GEMINI_TOOL_RESULT_CAP: '100' } });
  assert.equal(
    customItem.content[0].text,
    `[Gemini tool call: read_file]\nArguments: {"Path":"file.txt"}\nResult (ok): ${'H'.repeat(75)}[... 400 characters omitted from Gemini tool output ...]${'T'.repeat(25)}`,
  );

  for (const bad of ['0', 'abc']) {
    const [fallbackItem] = toInjectItems(agyHistory([
      toolCall('c4', 'run_command', '{"CommandLine":"cat big.log"}'),
      toolResult('c4', bigResult),
    ]), { env: { CODEX_GEMINI_TOOL_RESULT_CAP: bad } });
    assert.equal(fallbackItem.content[0].text, expectedDefault);
  }

  const emojiArgs = 'a'.repeat(199) + '\u{1F600}' + 'z';
  const emojiResult = 'a'.repeat(74) + '\u{1F600}' + 'm'.repeat(400) + '\u{1F600}' + 'b'.repeat(24);
  const [emojiItem] = toInjectItems(agyHistory([
    toolCall('e1', 'run_command', emojiArgs),
    toolResult('e1', emojiResult),
  ]), { env: { CODEX_GEMINI_TOOL_RESULT_CAP: '100' } });
  const emojiText = emojiItem.content[0].text;
  assert.equal(emojiText.isWellFormed(), true);
  assert.equal(
    emojiText,
    `[Gemini tool call: run_command]\nArguments: ${'a'.repeat(199)}...\nResult (ok): ${'a'.repeat(74)}[... 404 characters omitted from Gemini tool output ...]${'b'.repeat(24)}`,
  );

  const batchEntries = [
    { kind: 'message', role: 'user', stepIndex: 0, content: text('Run it') },
    toolCall('b1', 'run_command', '{"CommandLine":"cat big.log"}', 1),
    toolResult('b1', bigResult, { stepIndex: 2 }),
  ];
  const project = batch => toInjectItems(agyHistory(batch), { env: { CODEX_GEMINI_TOOL_RESULT_CAP: '100' } });
  // 50k uncapped would blow past 1000 bytes, but capped at 100 chars the whole turn fits in one batch.
  const batches = planInjectBatches(0, 3, batchEntries, project, { maxItems: 10, maxBytes: 1000 });
  assert.equal(batches.length, 1);
  assert.deepEqual([batches[0].start, batches[0].end, batches[0].final], [0, 3, true]);
  assert.equal(batches[0].items.length, 2);
});

test('fromAgyRows -> toInjectItems classifies ok, failed, and unknown protobuf outcomes and synthetic empty failure fallback', () => {
  const row = (idx, step) => ({
    idx,
    step_type: step.type,
    status: step.status,
    step_payload: toBinary(stepSchema, step),
  });
  const generic = (id, status, resultText) => create(stepSchema, {
    type: stepTypes.CORTEX_STEP_TYPE_GENERIC,
    status,
    metadata: { toolCall: { id, name: 'tool', argumentsJson: '{}' } },
    generic: { result: { result: resultText } },
  });

  const planner = create(stepSchema, {
    type: stepTypes.CORTEX_STEP_TYPE_PLANNER_RESPONSE,
    status: statuses.CORTEX_STEP_STATUS_DONE,
    plannerResponse: {
      toolCalls: [
        { id: 'c_done_empty', name: 'read_file', argumentsJson: '{"Path":"empty.txt"}' },
        { id: 'c_done_literal', name: 'read_file', argumentsJson: '{"Path":"note.txt"}' },
        { id: 'c_err_text', name: 'run_command', argumentsJson: '{"CommandLine":"false"}' },
        { id: 'c_err_empty', name: 'run_command', argumentsJson: '{"CommandLine":"boom"}' },
        { id: 'c_cancel_empty', name: 'write_file', argumentsJson: '{"Path":"b.txt"}' },
        { id: 'c_interrupt', name: 'write_file', argumentsJson: '{"Path":"out.txt"}' },
      ],
    },
  });

  const longPartial = 'P'.repeat(30) + 'm'.repeat(40) + 'Q'.repeat(10);
  const exported = fromAgyRows([
    row(0, planner),
    row(1, generic('c_done_empty', statuses.CORTEX_STEP_STATUS_DONE, '')),
    row(2, generic('c_done_literal', statuses.CORTEX_STEP_STATUS_DONE, unknownOutcome)),
    row(3, generic('c_err_text', statuses.CORTEX_STEP_STATUS_ERROR, 'permission denied')),
    row(4, generic('c_err_empty', statuses.CORTEX_STEP_STATUS_ERROR, '')),
    row(5, generic('c_cancel_empty', statuses.CORTEX_STEP_STATUS_CANCELED, '')),
    row(6, generic('c_interrupt', statuses.CORTEX_STEP_STATUS_INTERRUPTED, longPartial)),
  ]);

  const items = toInjectItems(exported, { env: { CODEX_GEMINI_TOOL_RESULT_CAP: '40' } });
  assert.deepEqual(items.map(item => item.content[0].text), [
    '[Gemini tool call: read_file]\nArguments: {"Path":"empty.txt"}\nResult (ok): ',
    `[Gemini tool call: read_file]\nArguments: {"Path":"note.txt"}\nResult (ok): ${unknownOutcome}`,
    '[Gemini tool call: run_command]\nArguments: {"CommandLine":"false"}\nResult (failed): permission denied',
    '[Gemini tool call: run_command]\nArguments: {"CommandLine":"boom"}\nResult (failed): Tool reported failure without details.',
    `[Gemini tool call: write_file]\nArguments: {"Path":"b.txt"}\nResult (unknown): ${UNKNOWN_GUIDANCE}`,
    `[Gemini tool call: write_file]\nArguments: {"Path":"out.txt"}\nResult (unknown): ${UNKNOWN_GUIDANCE}\nOutput: ${'P'.repeat(30)}[... 40 characters omitted from Gemini tool output ...]${'Q'.repeat(10)}`,
  ]);

  const [synthetic] = toInjectItems(agyHistory([
    toolCall('syn_err', 'run_command', '{"CommandLine":"fail"}'),
    toolResult('syn_err', '', { isError: true }),
  ]));
  assert.equal(
    synthetic.content[0].text,
    '[Gemini tool call: run_command]\nArguments: {"CommandLine":"fail"}\nResult (failed): Tool reported failure without details.',
  );
});
