import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cutGeminiHistory, pendingSegment, readState, recoverSync, syncGeminiTurn, threadName, updateThreadState } from './session/sync.mjs';
import { readLedger } from './session/ledger.mjs';
import { syncKey, toInjectItems } from './adapters/codex/project.mjs';
import { fromAgyRows } from './adapters/agy/export.mjs';
import { toBinary, create } from '@bufbuild/protobuf';
import { stepSchema, stepTypes, statuses } from './adapters/agy/descriptors.mjs';
import { testClient } from './test-support/codex-client.mjs';
import { verifyInstallation, exportConversation } from './adapters/agy/guard.mjs';
import { writeConversation } from './adapters/agy/store.mjs';
import { planImport } from './adapters/agy/import.mjs';

const text = value => [{ kind: 'text', text: value }];
const call = { kind: 'tool_call', callId: 'read', name: 'read_file', arguments: { encoding: 'json', value: '{}' } };
const history = entries => ({ version: 1, scope: 'request', source: { format: 'agy-steps',
  value: entries.map((_e, idx) => ({ idx })) }, entries });
const turn = () => ({ agyConversationId: randomUUID(), turnId: randomUUID(), importedStepCount: 0, model: 'gemini-test' });
const fixture = history([{ kind: 'message', role: 'user', content: text('Read it') }, call]);

test('project interrupted calls and keep Gemini reasoning, artifacts and refused text out of Codex', () => {
  const refusal = { kind: 'refusal', text: 'declined' };
  const reply = { kind: 'message', role: 'assistant', refusal: { provider: 'google' } };
  const items = toInjectItems(history([...fixture.entries, { kind: 'reasoning' }, { kind: 'artifact' },
    { ...reply, content: text('whole refusal') }, { ...reply, content: [refusal, ...text('other text')] }]));
  assert.deepEqual(items.map(i => [i.type, i.role]), [['message', 'user'], ['message', 'assistant'], ['message', 'assistant']]);
  assert.equal(
    items[1].content[0].text,
    '[Gemini tool call: read_file]\nArguments: {}\nResult (unknown): Execution ended without confirmation. Verify the current state before retrying.',
  );
  assert.deepEqual(items[2].content, [{ type: 'output_text', text: 'other text' }]);
});

test('a Gemini user image reaches Codex history and its sync key covers the image data', () => {
  const items = data => {
    const step = create(stepSchema, { type: stepTypes.CORTEX_STEP_TYPE_USER_INPUT, status: statuses.CORTEX_STEP_STATUS_DONE,
      userInput: { userResponse: 'look', media: [{ mimeType: 'image/png', inlineData: Buffer.from(data) }] } });
    return toInjectItems(fromAgyRows([{ idx: 0, step_type: step.type, status: step.status, step_payload: toBinary(stepSchema, step) }]));
  };
  const [message] = items('first');
  assert.deepEqual(message.content, [{ type: 'input_text', text: 'look' },
    { type: 'input_image', image_url: 'data:image/png;base64,' + Buffer.from('first').toString('base64') }]);
  assert.notEqual(syncKey(message), syncKey(items('second')[0]));
});

for (const mode of ['partial', 'absent', 'task_started', 'turn_aborted']) {
  const partial = mode === 'partial';
  const interrupted = mode === 'task_started' || mode === 'turn_aborted';
  test(interrupted ? 'recovery stops at ' + mode : partial ? 'partial append blocks replay and keeps the journal' : 'fresh writer retries a missing append once', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-sync-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const threadId = randomUUID();
    const path = join(dir, 'rollout');
    const record = row => appendFileSync(path, JSON.stringify(row) + '\n');
    record({ type: 'session_meta', payload: { id: threadId } });
    const append = item => record({ type: 'response_item', payload: item });
    // Identical earlier history must never count as proof of this append.
    toInjectItems(fixture).forEach(append);
    const ctx = { dir, path, threadId, ownerId: randomUUID(), call: async (_method, { items }) => {
      if (partial) append(items[0]);
      if (interrupted) record({ type: 'event_msg', payload: { type: mode } });
      throw new Error('disconnected');
    } };
    const segment = turn();
    await assert.rejects(syncGeminiTurn(ctx, segment, () => fixture), /disconnected/);
    const retries = [];
    const call = async (_method, { items }) => { retries.push(items); items.forEach(append); };
    await assert.rejects(recoverSync({ ...ctx, call }), interrupted ? /history changed/ : partial ? /Partial/ : /Reconnect/);
    const next = { ...ctx, ownerId: randomUUID(), call };
    if (partial || interrupted) {
      await assert.rejects(recoverSync(next), interrupted ? /history changed/ : /Partial/);
      assert.ok(pendingSegment(dir, threadId));
      assert.equal(retries.length, 0);
    } else {
      await assert.rejects(recoverSync({ ...next, sharedServer: true }), /may still commit/);
      assert.equal(retries.length, 0);
      assert.equal(readLedger(dir, threadId).length, 0);
      await recoverSync(next);
      await recoverSync(next);
      assert.equal(retries.length, 1);
      assert.equal(readLedger(dir, threadId).length, 1);
      assert.equal(pendingSegment(dir, threadId), undefined);
      await syncGeminiTurn(next, segment, (_id, { fromStep }) => {
        assert.equal(fromStep, 2);
        return history([]);
      });
      assert.equal(retries.length, 1);
    }
  });
}

test('the shim resumes a new thread after a disconnect before its very first injection',
  { skip: process.env.CODEX_ROUTING_INTEGRATION !== '1' || process.env.CODEX_AGY_INTEGRATION !== '1' }, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'gemini-first-'));
    const dir = join(cwd, 'threads');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const env = { ...process.env, CODEX_HOME: cwd, CODEX_PI_STATE_KEY_FILE: join(cwd, 'key'), OPENAI_API_KEY: 'fixture' };
    const args = ['--no-daemon'];
    let client = await testClient(args, { cwd, env: { ...env, CODEX_BRIDGE_GEMINI: '0' } });
    t.after(() => client.close());
    await client.initialize();
    const { thread } = await client.call('thread/start', { cwd });
    const ctx = { dir, path: thread.path, threadId: thread.id, ownerId: randomUUID(), writerGroup: client.writerGroup, call: (method, params) => {
      if (method === 'thread/inject_items') throw new Error('disconnected');
      return client.call(method, params);
    } };
    const stateDir = join(cwd, 'agy-guard');
    const { template } = await verifyInstallation({ stateDir });
    const segment = { ...turn(), importedStepCount: 1 };
    const previous = { kind: 'message', role: 'user', content: text('already in Codex') };
    const marker = join(cwd, 'tool-ran');
    const command = { ...call, name: 'exec_command', arguments: { encoding: 'json', value: JSON.stringify({ cmd: 'touch ' + marker }) } };
    const { steps } = planImport(history([previous, fixture.entries[0], command]));
    writeConversation(cwd, template, steps, segment.agyConversationId);
    await assert.rejects(syncGeminiTurn(ctx, segment, (id, range) =>
      exportConversation(id, { ...range, home: cwd, stateDir })), /disconnected/);
    await client.close();
    client = await testClient(args, { cwd, env: { ...env, CODEX_BRIDGE_GEMINI: '1' } });
    await client.initialize();
    await client.call('thread/resume', { threadId: thread.id });
    assert.equal(pendingSegment(dir, thread.id), undefined);
    const rows = readFileSync(thread.path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.filter(row => row.payload.content?.[0]?.text === 'already in Codex').length, 0);
    assert.equal(rows.filter(row => row.payload.content?.[0]?.text === 'Read it').length, 1);
    assert.equal(rows.filter(row => row.payload.call_id === 'read').length, 0);
    assert.equal(rows.filter(row => row.payload.role === 'assistant' &&
      row.payload.content?.[0]?.text?.startsWith('[Gemini tool call: exec_command]\n')).length, 1);
    assert.equal(existsSync(marker), false);
  });

test('Gemini thread names preserve whole emoji and fit the title limit', () => {
  const prefix = 'a'.repeat(59);
  assert.equal(threadName(prefix + '🙂'), prefix + '🙂');
  assert.equal(threadName(prefix + '🙂b'), prefix + '…');
  assert.equal(threadName('a'.repeat(58) + '👩‍💻bc'), 'a'.repeat(58) + '👩‍💻…');
});

test('chunked sync gates terminal cleanup on final batch, preserves refusal anchor across crash recovery, and persists goalDirty on empty sync', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-chunk-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const threadId = randomUUID();
  const path = join(dir, 'rollout');
  const record = row => appendFileSync(path, JSON.stringify(row) + '\n');
  record({ type: 'session_meta', payload: { id: threadId } });
  const append = item => record({ type: 'response_item', payload: item });

  const agyConversationId = randomUUID();
  const turnId = randomUUID();
  const turnObj = { id: turnId, status: 'completed', durationMs: 500, items: [{ type: 'agentMessage', id: 'm1', text: 'nope' }] };
  const allEntries = [
    { kind: 'message', role: 'user', stepIndex: 0, content: text('step 0') },
    { kind: 'tool_call', stepIndex: 1, callId: 'c1', name: 'read_file', arguments: { encoding: 'json', value: '{}' } },
    { kind: 'tool_result', stepIndex: 2, callId: 'c1', content: text('res 1') },
    { kind: 'message', role: 'assistant', stepIndex: 3, content: text('refused reply') },
  ];
  const sliceHistory = fromStep => ({
    version: 1,
    scope: 'request',
    source: { format: 'agy-steps', value: [0, 1, 2, 3].filter(idx => idx >= fromStep).map(idx => ({ idx })) },
    entries: allEntries.filter(e => e.stepIndex >= fromStep),
  });

  const savedTerminal = {
    agyConversationId, turnId, importedStepCount: 0, model: 'gemini-test',
    turn: turnObj, refused: true, goalDirty: true, chunkLimits: { maxItems: 1, maxBytes: 1024 * 1024 },
  };
  updateThreadState(dir, threadId, { terminal: savedTerminal });

  // Case A: fail on non-final batch 0 (final: false), then recover via recoverSync + syncGeminiTurn(terminal)
  // (matching recoverTerminal), ensuring refusal.anchor has exact length 2 with zero duplicated keys.
  let batch0Failed = false;
  const ctxBatch0 = {
    dir, path, threadId, ownerId: randomUUID(),
    call: async () => {
      batch0Failed = true;
      throw new Error('disconnected on batch 0');
    },
  };
  await assert.rejects(
    syncGeminiTurn(ctxBatch0, savedTerminal, (_id, { fromStep }) => sliceHistory(fromStep)),
    /disconnected on batch 0/,
  );
  assert.equal(batch0Failed, true);
  assert.equal(readState(dir, threadId).segments[0].pendingSync.final, false);

  const next = {
    dir, path, threadId, ownerId: randomUUID(),
    call: async (_method, { items }) => { items.forEach(append); return {}; },
  };
  // recoverSync commits batch 0 (final: false), appending batch 0's 1 key to state.terminal.refusalAnchor.
  await recoverSync(next);
  const afterBatch0 = readState(dir, threadId);
  assert.ok(afterBatch0.terminal);
  assert.equal(afterBatch0.terminal.refusalAnchor.length, 1);
  assert.equal(afterBatch0.segments[0].syncedStepCount, 1);
  assert.equal(afterBatch0.segments[0].display, undefined);

  // syncGeminiTurn on remaining terminal commits final batch 1 (steps 1-3) with exact 2-key anchor (no duplicates).
  await syncGeminiTurn(next, afterBatch0.terminal, (_id, { fromStep }) => sliceHistory(fromStep));
  const done = readState(dir, threadId);
  assert.equal(done.terminal, undefined);
  assert.equal(done.segments[0].goalDirty, true);
  assert.equal(done.segments[0].syncedStepCount, 4);
  assert.equal(done.segments[0].display.length, 1);
  assert.equal(done.segments[0].display[0].refusal.anchor.length, 2);
  assert.equal(new Set(done.segments[0].display[0].refusal.anchor).size, 2);

  // Empty-batch sync still sets goalDirty and clears terminal.
  const emptyTurnId = randomUUID();
  const emptyRecord = {
    agyConversationId, turnId: emptyTurnId, importedStepCount: 0, model: 'gemini-test',
    turn: { id: emptyTurnId, status: 'interrupted', durationMs: 100, items: [] }, goalDirty: true,
  };
  updateThreadState(dir, threadId, {
    segments: [{ ...done.segments[0], goalDirty: undefined }],
    terminal: emptyRecord,
  });
  await syncGeminiTurn(next, emptyRecord, (_id, { fromStep }) => ({
    version: 1, scope: 'request', source: { format: 'agy-steps', value: [{ idx: fromStep }] },
    entries: [{ kind: 'artifact', stepIndex: fromStep }],
  }));
  const afterEmpty = readState(dir, threadId);
  assert.equal(afterEmpty.terminal, undefined);
  assert.equal(afterEmpty.segments[0].goalDirty, true);
});

test('cutGeminiHistory scopes goalUsageOffset to deferGoalContinuation, omits goalRun, skips superseded segments, and handles dirty rebuild success and fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-cut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = randomUUID(), forkNoDefer = randomUUID(), forkDefer = randomUUID();
  const supersededId = randomUUID(), activeDirtyId = randomUUID(), rebuiltId = randomUUID();
  const offset = { createdAt: 1700000000, tokensUsed: 420, timeUsedSeconds: 12, lastAccountedTurnId: 't1' };
  updateThreadState(dir, source, {
    selection: { model: 'gemini/gemini-4-neon', effort: 'medium' },
    goalRun: { turnId: 'stale', startedAt: 1000, liveTokens: 10, codexCreatedAt: 1700000000, pendingStatus: null },
    goalUsageOffset: offset,
    segments: [
      { agyConversationId: supersededId, afterCodexTurnId: null, cwd: dir, importedStepCount: 0, syncedStepCount: 1, goalDirty: true },
      { agyConversationId: activeDirtyId, afterCodexTurnId: null, cwd: dir, importedStepCount: 0, syncedStepCount: 3, goalDirty: true },
    ],
  });

  // Fallback path (export fails): never touches real ~/.gemini, drops goalDirty and agyConversationId.
  const exportedIds = [];
  await cutGeminiHistory(dir, source, forkNoDefer, [], false, {
    deferGoalContinuation: false, cwd: dir, home: dir, stateDir: dir,
    exportConv: async id => { exportedIds.push(id); throw new Error('missing db'); },
  });
  // Superseded segment with same anchor was skipped without calling exportConv.
  assert.deepEqual(exportedIds, [activeDirtyId]);
  const noDeferState = readState(dir, forkNoDefer);
  assert.equal(noDeferState.goalRun, undefined);
  assert.equal(noDeferState.goalUsageOffset, undefined);
  assert.equal(noDeferState.segments[0].goalDirty, undefined);
  assert.equal(noDeferState.segments[0].agyConversationId, undefined);
  assert.equal(noDeferState.segments[1].goalDirty, undefined);
  assert.equal(noDeferState.segments[1].agyConversationId, undefined);

  // Success path: strips artifact entries, drops goalDirty, updates cwd/conversation ID/step counts, copies offset on deferGoalContinuation.
  const forkCwd = join(dir, 'fork-cwd');
  let importedEntries;
  await cutGeminiHistory(dir, source, forkDefer, [], false, {
    deferGoalContinuation: true, cwd: forkCwd, home: dir, stateDir: dir,
    exportConv: async id => {
      assert.equal(id, activeDirtyId);
      return {
        version: 1, scope: 'request',
        source: { format: 'agy-steps', value: [{ idx: 0 }, { idx: 1 }, { idx: 2 }] },
        entries: [
          { kind: 'message', role: 'user', content: text('/goal hi') },
          { kind: 'artifact', provider: 'google' },
          { kind: 'message', role: 'assistant', content: text('working') },
        ],
      };
    },
    importConv: async (cleaned, opts) => {
      assert.equal(opts.cwd, forkCwd);
      importedEntries = cleaned.entries;
      return { conversationId: rebuiltId, importedStepCount: 2 };
    },
  });
  const deferState = readState(dir, forkDefer);
  assert.equal(deferState.goalRun, undefined);
  assert.deepEqual(deferState.goalUsageOffset, offset);
  assert.equal(deferState.segments[0].agyConversationId, undefined);
  assert.equal(deferState.segments[1].goalDirty, undefined);
  assert.equal(deferState.segments[1].cwd, forkCwd);
  assert.equal(deferState.segments[1].agyConversationId, rebuiltId);
  assert.equal(deferState.segments[1].importedStepCount, 2);
  assert.equal(deferState.segments[1].syncedStepCount, 2);
  assert.equal(importedEntries.some(e => e.kind === 'artifact'), false);

  // Unsynced trailing rows (idx >= syncedStepCount) fall back to agyConversationId: undefined instead of baking unsynced steps.
  const forkUnsynced = randomUUID();
  await cutGeminiHistory(dir, source, forkUnsynced, [], false, {
    deferGoalContinuation: false, cwd: dir, home: dir, stateDir: dir,
    exportConv: async () => ({
      version: 1, scope: 'request',
      source: { format: 'agy-steps', value: [{ idx: 0 }, { idx: 3 }] },
      entries: [{ kind: 'message', role: 'user', content: text('unsynced') }],
    }),
    importConv: async () => { throw new Error('must not import unsynced conversation'); },
  });
  assert.equal(readState(dir, forkUnsynced).segments[1].agyConversationId, undefined);
});

test('a question Gemini prints after agy cancels ask_question reaches Codex history once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-question-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const threadId = randomUUID();
  const path = join(dir, 'rollout');
  appendFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n');
  const ctx = { dir, path, threadId, ownerId: randomUUID(), call: async (_method, { items }) => {
    for (const item of items) appendFileSync(path, JSON.stringify({ type: 'response_item', payload: item }) + '\n');
    return {};
  } };
  const question = 'Red or blue?\n- [1] Red\n- [2] Blue';
  const ask = { kind: 'tool_call', stepIndex: 1, callId: 'ask', name: 'ask_question', arguments: { encoding: 'json', value: '{}' } };
  const exported = { version: 1, scope: 'request', source: { format: 'agy-steps', value: [{ idx: 0 }, { idx: 1 }, { idx: 2 }] },
    entries: [{ kind: 'message', role: 'user', stepIndex: 0, content: text('Pick') }, ask,
      { kind: 'tool_result', stepIndex: 2, callId: 'ask', isError: true, content: text('The tool outcome is unknown.') }] };
  const record = { ...turn(), turn: { id: randomUUID(), status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [] },
    { type: 'dynamicToolCall', id: 'ask', tool: 'ask_question', status: 'failed' },
    { type: 'agentMessage', id: 'm', text: '\n' + question + '\n' }] } };
  record.turnId = record.turn.id;
  await syncGeminiTurn(ctx, record, () => exported);
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'response_item');
  const last = rows.at(-1).payload;
  assert.equal(last.role, 'assistant');
  assert.deepEqual(last.content, [{ type: 'output_text', text: question }]);
  const questionRows = list => list.filter(row => row.payload.role === 'assistant' && row.payload.content?.[0]?.text === question);
  assert.equal(questionRows(rows).length, 1);
  assert.equal(rows.filter(row => row.payload.role === 'assistant').length, 2);

  // If agy already stored the question as an assistant step, sync must not append a duplicate.
  const runCase = async (label, exportedCase, overrides = {}) => {
    const id = randomUUID();
    const rolloutPath = join(dir, 'rollout-' + label);
    appendFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
    const caseCtx = { ...ctx, path: rolloutPath, threadId: id, call: async (_method, { items }) => {
      for (const item of items) appendFileSync(rolloutPath, JSON.stringify({ type: 'response_item', payload: item }) + '\n');
      return {};
    } };
    const caseTurn = { ...record.turn, id: randomUUID() };
    await syncGeminiTurn(caseCtx, { ...turn(), ...overrides, turnId: caseTurn.id, turn: caseTurn }, () => exportedCase);
    return readFileSync(rolloutPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'response_item');
  };
  const alreadySaved = {
    ...exported,
    source: { format: 'agy-steps', value: [...exported.source.value, { idx: 3 }] },
    entries: [...exported.entries, { kind: 'message', role: 'assistant', stepIndex: 3, content: text(question) }],
  };
  const savedRows = await runCase('saved', alreadySaved);
  assert.equal(questionRows(savedRows).length, 1);
  assert.equal(savedRows.filter(row => row.payload.role === 'assistant').length, 2);
  const refusedRows = await runCase('refused', exported, { refused: true, stopReason: 'refusal' });
  assert.equal(questionRows(refusedRows).length, 0);
  assert.equal(refusedRows.filter(row => row.payload.role === 'assistant').length, 1);
});
