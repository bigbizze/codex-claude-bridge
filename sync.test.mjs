import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { threadName, syncGeminiTurn, pendingSegment, recoverSync } from './session/sync.mjs';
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
  assert.deepEqual(items.map(i => i.type), ['message','function_call','function_call_output','message']);
  assert.equal(items[1].call_id, items[2].call_id);
  assert.match(JSON.stringify(items[2].output), /outcome is unknown/);
  assert.deepEqual(items[3].content, [{ type: 'output_text', text: 'other text' }]);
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
    assert.equal(rows.filter(row => row.payload.call_id === 'read').length, 2);
    assert.equal(existsSync(marker), false);
  });

test('Gemini thread names preserve whole emoji and fit the title limit', () => {
  const prefix = 'a'.repeat(59);
  assert.equal(threadName(prefix + '🙂'), prefix + '🙂');
  assert.equal(threadName(prefix + '🙂b'), prefix + '…');
  assert.equal(threadName('a'.repeat(58) + '👩‍💻bc'), 'a'.repeat(58) + '👩‍💻…');
});
