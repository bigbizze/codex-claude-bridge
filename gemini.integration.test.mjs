import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { on, once } from 'node:events';
import { catalog, createBridge, createCodec } from './proxy/bridge.mjs';
import { socketClient, testClient } from './test-support/codex-client.mjs';
import { discoverGemini, withGeminiModels } from './adapters/agy/models.mjs';
import { readState } from './session/sync.mjs';
import { databasePath } from './adapters/agy/store.mjs';

test('stock app-server client selects Gemini, gets a live turn and resumes its saved items', {
  skip: process.env.CODEX_AGY_LIVE !== '1' || process.env.CODEX_BRIDGE_AGY_IMPORT === '0', timeout: 180000,
}, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-gemini-live-'));
  const env = { ...process.env, CODEX_BRIDGE_GEMINI: '1', CODEX_HOME: cwd, OPENAI_API_KEY: 'local-fixture',
    CODEX_PI_STATE_KEY_FILE: join(cwd, 'key'), CODEX_PI_BRIDGE_TOKEN: 'fixture' };
  const skillDir = join(cwd, 'skills', 'reply-marker');
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, 'SKILL.md');
  const skillWord = randomBytes(6).toString('hex');
  writeFileSync(skillPath, '---\nname: reply-marker\ndescription: Return the fixture marker.\n---\nReply with exactly ' + skillWord);
  const gemini = await discoverGemini();
  const claude = { provider: 'anthropic', id: 'claude-test', api: 'anthropic-messages', input: ['text'], reasoning: true, contextWindow: 1000000 };
  const claudeId = 'anthropic/claude-test';
  const calls = [];
  const word = randomBytes(5).toString('hex');
  const bridge = createBridge({ token: 'fixture', codec: createCodec(randomBytes(32)), ledgerDir: join(cwd, 'threads'),
    registry: { getAvailable: () => [claude], async *streamSimple(_model, context) {
      calls.push(context);
      yield { type: 'done', reason: 'stop', message: { content: [{ type: 'text', text: 'The fixture code is ' + word }],
        usage: { input: 10, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 18 } } };
    } } });
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  t.after(() => bridge.close());
  const captureUrl = 'http://127.0.0.1:' + bridge.server.address().port;
  const models = join(cwd, 'models.json');
  writeFileSync(models, JSON.stringify(withGeminiModels(catalog([claude]), gemini.families, gemini.images)));
  writeFileSync(join(cwd, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }), { mode: 0o600 });
  const args = ['--no-daemon', '-c', 'model_provider="pi_claude"', '-c', 'model_providers.pi_claude.name="Pi Claude"',
    '-c', 'model_providers.pi_claude.base_url=' + JSON.stringify(captureUrl + '/v1'), '-c', 'model_providers.pi_claude.wire_api="responses"',
    '-c', 'model_providers.pi_claude.env_http_headers={"x-codex-bridge-token"="CODEX_PI_BRIDGE_TOKEN"}',
    '-c', 'model_providers.pi_claude.supports_websockets=false', '-c', 'model=' + JSON.stringify(claudeId),
    '-c', 'web_search="disabled"', '-c', 'model_catalog_json=' + JSON.stringify(models)];
  const options = { cwd, env, gemini, captureUrl };
  let client = await testClient(args, options);
  t.after(() => client.close());
  await client.initialize();
  const { data } = await client.call('model/list');
  const model = 'gemini/gemini-4-neon';
  assert.ok(data.some(item => item.model === model));
  const shared = env.CODEX_BRIDGE_SHARED_TEST === '1';
  const { thread } = await client.call('thread/start', { cwd, historyMode: 'paginated',
    ...(shared && { sandbox: 'danger-full-access', approvalPolicy: 'never' }) });
  const threadId = thread.id;
  t.after(() => {
    for (const segment of readState(join(cwd, 'threads'), threadId).segments) {
      if (!segment.agyConversationId) continue;
      for (const suffix of ['', '-wal','-shm']) rmSync(databasePath(homedir(), segment.agyConversationId) + suffix, { force: true });
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  async function prompt(text, extra = []) {
    const updates = on(client.lines, 'line', { signal: AbortSignal.timeout(110000) });
    try {
    const result = await client.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }, ...extra] });
    for await (const [line] of updates) {
      const message = JSON.parse(line);
      assert.notEqual(message.method, 'item/commandExecution/requestApproval');
      if (message.method === 'item/tool/requestUserInput') throw new Error(message.params.questions[0].question);
      if (message.method === 'turn/completed') {
        const terminal = message.params.turn;
        assert.equal(terminal.id, result.turn.id);
        assert.equal(terminal.status, 'completed', JSON.stringify(terminal.error));
        return terminal;
      }
    }
    } finally { await updates.return(); }
  }
  await prompt('Give me the fixture code.');
  await client.call('thread/settings/update', { threadId, model, effort: 'low' });
  let terminal;
  if (shared) {
    const fork = await client.call('thread/fork', { threadId });
    await client.call('thread/settings/update', { threadId: fork.thread.id, model, effort: 'low' });
    const policyUpdates = on(client.lines, 'line', { signal: AbortSignal.timeout(10000) });
    try {
      const { turn: rejectedTurn } = await client.call('turn/start', {
        threadId: fork.thread.id, approvalsReviewer: 'auto_review', approvalPolicy: 'on-request',
        input: [{ type: 'text', text: 'Must stop before dispatch' }],
      });
      for await (const [line] of policyUpdates) {
        const message = JSON.parse(line);
        if (message.method === 'turn/completed' && message.params.turn.id === rejectedTurn.id) {
          assert.equal(message.params.turn.status, 'failed');
          assert.match(message.params.turn.error?.message ?? '', /cannot use automatic approval review/);
          break;
        }
      }
    } finally { await policyUpdates.return(); }
    const service = client;
    t.after(() => service.close());
    const socket = join(cwd, 'shared.sock');
    const observer = await socketClient(socket);
    t.after(() => observer.close());
    await observer.initialize();
    const updates = on(client.lines, 'line', { signal: AbortSignal.timeout(90000) });
    const signal = AbortSignal.timeout(90000);
    try {
      const { turn } = await client.call('turn/start', { threadId, input: [{ type: 'text',
        text: 'First use your terminal to run sleep 3. Then reply with only the fixture code from the previous assistant message.' }] });
      for await (const [line] of updates) {
        const message = JSON.parse(line);
        if (message.method === 'turn/completed') assert.fail('Gemini completed before the disconnect test');
        if (message.method === 'item/started' && message.params.item.type === 'dynamicToolCall') break;
      }
      await assert.rejects(client.call('thread/compact/start', { threadId }), /active Gemini turn/);
      await assert.rejects(observer.call('thread/resume', { threadId, sandbox: 'read-only' }), /without overrides/);
      await assert.rejects(observer.call('thread/resume', {
        threadId: fork.thread.id, path: thread.path, sandbox: 'read-only',
      }), /does not match/);
      const replay = on(observer.lines, 'line', { signal });
      try {
        await observer.call('thread/resume', { threadId });
        for await (const [line] of replay) {
          const message = JSON.parse(line);
          if (message.method === 'item/started' && message.params.item.type === 'dynamicToolCall') {
            assert.equal(message.params.turnId, turn.id);
            break;
          }
          if (message.method === 'turn/completed') assert.fail('Missing active tool on late attach');
        }
      } finally { await replay.return(); }
      await Promise.all([client.disconnect(), observer.close()]);
      function saved() {
        return readState(join(cwd, 'threads'), threadId).segments.flatMap(s => s.display ?? [])
          .find(record => record.turn.id === turn.id)?.turn;
      }
      while (!(terminal = saved())) await sleep(100, undefined, { signal });
    } finally { await updates.return(); }
    client = await socketClient(socket);
  } else {
    terminal = await prompt('Reply with the fixture code from the previous assistant message. Do not use tools.');
    await client.close();
    client = await testClient(args, options);
  }
  assert.ok(terminal.items.some(item => item.type === 'agentMessage' && item.text.includes(word)));
  assert.equal(calls.length, 1);
  await client.initialize();
  const resumed = await client.call('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: { limit: 1 } });
  assert.equal(resumed.model, model);
  assert.equal(resumed.initialTurnsPage.data[0].id, terminal.id);
  const items = await client.call('thread/items/list', { threadId, turnId: terminal.id });
  assert.deepEqual(items.data.map(e => e.item.id), terminal.items.map(i => i.id));
  assert.ok(!readFileSync(thread.path,'utf8').includes('"model":"gemini/'));
  await client.call('thread/settings/update', { threadId, model: claudeId, effort: 'low' });
  await prompt('Read the previous turn.');
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(calls[1].messages), /previous assistant message/);
  if (shared) {
    const replies = calls[1].messages.filter(m => m.role === 'assistant').flatMap(m => m.content);
    assert.equal(replies.filter(part => part.type === 'text' && part.text.trim() === word).length, 1);
  }
  await client.call('thread/settings/update', { threadId, model, effort: 'low' });
  const skill = { type: 'skill', name: 'reply-marker', path: skillPath };
  const reply = await prompt('Use the selected skill. Reply with its marker only.', [skill]);
  assert.ok(reply.items.some(item => item.type === 'agentMessage' && item.text.includes(skillWord)));
  assert.deepEqual(reply.items[0].content.at(-1), skill);
  await client.call('thread/settings/update', { threadId, model: claudeId, effort: 'low' });
  await prompt('Continue after the skill turn.');
  const history = JSON.stringify(calls.at(-1).messages.filter(message => message.role === 'user'));
  assert.ok(history.includes('Use the selected skill.'));
  assert.ok(history.includes('/reply-marker'));
});

async function startLiveGeminiThread(t, prefix, { onClaude } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  const env = { ...process.env, CODEX_BRIDGE_GEMINI: '1', CODEX_HOME: cwd, OPENAI_API_KEY: 'local-fixture',
    CODEX_PI_STATE_KEY_FILE: join(cwd, 'key'), CODEX_PI_BRIDGE_TOKEN: 'fixture' };
  const gemini = await discoverGemini();
  const claude = { provider: 'anthropic', id: 'claude-test', api: 'anthropic-messages', input: ['text'], reasoning: true, contextWindow: 1000000 };
  const claudeId = 'anthropic/claude-test';
  const bridge = createBridge({ token: 'fixture', codec: createCodec(randomBytes(32)), ledgerDir: join(cwd, 'threads'),
    registry: { getAvailable: () => [claude], async *streamSimple(model, context) {
      if (!onClaude) throw new Error('Backend A model must not run during Gemini-only test');
      yield* onClaude(model, context);
    } } });
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  t.after(() => bridge.close());
  const captureUrl = 'http://127.0.0.1:' + bridge.server.address().port;
  const models = join(cwd, 'models.json');
  writeFileSync(models, JSON.stringify(withGeminiModels(catalog([claude]), gemini.families, gemini.images)));
  writeFileSync(join(cwd, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }), { mode: 0o600 });
  const args = ['--no-daemon', '-c', 'model_provider="pi_claude"', '-c', 'model_providers.pi_claude.name="Pi Claude"',
    '-c', 'model_providers.pi_claude.base_url=' + JSON.stringify(captureUrl + '/v1'), '-c', 'model_providers.pi_claude.wire_api="responses"',
    '-c', 'model_providers.pi_claude.env_http_headers={"x-codex-bridge-token"="CODEX_PI_BRIDGE_TOKEN"}',
    '-c', 'model_providers.pi_claude.supports_websockets=false', '-c', 'model=' + JSON.stringify(claudeId),
    '-c', 'web_search="disabled"', '-c', 'model_catalog_json=' + JSON.stringify(models)];
  const options = { cwd, env, gemini, captureUrl };
  let client = await testClient(args, options);
  t.after(() => client.close());
  await client.initialize();
  const model = 'gemini/gemini-4-neon';
  const { thread } = await client.call('thread/start', { cwd, model, effort: 'low', sandbox: 'danger-full-access', approvalPolicy: 'never' });
  const threadId = thread.id;
  t.after(() => {
    for (const segment of readState(join(cwd, 'threads'), threadId).segments) {
      if (!segment.agyConversationId) continue;
      for (const suffix of ['', '-wal', '-shm']) rmSync(databasePath(homedir(), segment.agyConversationId) + suffix, { force: true });
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  async function reopen() {
    await client.close();
    client = await testClient(args, options);
    await client.initialize();
    return client;
  }
  return { cwd, gemini, client, thread, threadId, claudeId, reopen };
}

test('stock app-server client runs a Gemini-only /goal to completion through real codex app-server and agy', {
  skip: process.env.CODEX_AGY_LIVE !== '1', timeout: 180000,
}, async t => {
  const { cwd, gemini, client, thread, threadId } = await startLiveGeminiThread(t, 'bridge-gemini-goal-live-');
  assert.equal(gemini.facts.supportsGoal, true);

  const updates = on(client.lines, 'line', { signal: AbortSignal.timeout(120000) });
  let goalReply;
  try {
    goalReply = await client.call('thread/goal/set', {
      threadId,
      objective: 'Create a file named goal-done.txt containing ok in the current directory, then reply with <!-- GOAL_COMPLETE -->.',
      status: 'active',
      origin: 'user',
    });
    assert.equal(goalReply.goal.status, 'active');
    for await (const [line] of updates) {
      const message = JSON.parse(line);
      if (message.method === 'turn/completed') {
        assert.equal(message.params.turn.status, 'completed', JSON.stringify(message.params.turn.error));
        break;
      }
    }
  } finally { await updates.return(); }

  const fetched = await client.call('thread/goal/get', { threadId });
  assert.equal(fetched.goal.status, 'complete');
  assert.ok(fetched.goal.tokensUsed > 0);
  const state = readState(join(cwd, 'threads'), threadId);
  assert.equal(state.goalRun, null);
  assert.equal(state.segments.at(-1).goalDirty, undefined);
  assert.ok(!readFileSync(thread.path, 'utf8').includes('User set the goal:'));
});

test('stock app-server client steers an active Gemini turn mid-tool and replays the steered userMessage on resume', {
  skip: process.env.CODEX_AGY_LIVE !== '1', timeout: 180000,
}, async t => {
  const { client: initialClient, threadId, reopen } = await startLiveGeminiThread(t, 'bridge-gemini-steer-live-');
  let client = initialClient;

  const part1 = 'PART1_' + randomBytes(4).toString('hex');
  const steerAck = 'STEER_ACK_' + randomBytes(4).toString('hex');
  const updates = on(client.lines, 'line', { signal: AbortSignal.timeout(120000) });
  let terminal;
  let steered = false;
  let sawSteerUserItem = false;
  try {
    const { turn } = await client.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: `Run two separate shell commands one at a time. First run: sleep 2 && echo ${part1}. Only after that finishes, run: echo ORIGINAL_SECOND_STEP.` }],
    });
    for await (const [line] of updates) {
      const message = JSON.parse(line);
      if (!steered && message.method === 'item/started' && ['commandExecution', 'dynamicToolCall'].includes(message.params.item.type)) {
        steered = true;
        const reply = await client.call('turn/steer', {
          threadId,
          expectedTurnId: turn.id,
          clientUserMessageId: 'live-steer-1',
          input: [{ type: 'text', text: `Skip the second command completely. Do not run ORIGINAL_SECOND_STEP. Reply with ${part1} and ${steerAck} only.` }],
        });
        assert.equal(reply.turnId, turn.id);
      }
      if (message.method === 'item/completed' && message.params.item.type === 'userMessage' && message.params.item.clientId === 'live-steer-1') {
        sawSteerUserItem = true;
      }
      if (message.method === 'turn/completed') {
        terminal = message.params.turn;
        assert.equal(terminal.status, 'completed', JSON.stringify(terminal.error));
        break;
      }
    }
  } finally { await updates.return(); }

  assert.equal(steered, true);
  assert.equal(sawSteerUserItem, true);
  assert.ok(terminal.items.some(item => item.type === 'agentMessage' && item.text.includes(steerAck)));
  assert.ok(terminal.items.some(item => item.type === 'userMessage' && item.clientId === 'live-steer-1'));

  client = await reopen();
  await client.call('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: { limit: 1 } });
  const items = await client.call('thread/items/list', { threadId, turnId: terminal.id });
  assert.ok(items.data.some(entry => entry.item.type === 'userMessage' && entry.item.clientId === 'live-steer-1'));
});

test('stock app-server client sends an idle check-in prompt and ends cleanly when Gemini waits on a background command', {
  skip: process.env.CODEX_AGY_LIVE !== '1', timeout: 180000,
}, async t => {
  const prevIdle = process.env.CODEX_GEMINI_IDLE_MS;
  process.env.CODEX_GEMINI_IDLE_MS = '15000';
  t.after(() => {
    if (prevIdle === undefined) delete process.env.CODEX_GEMINI_IDLE_MS;
    else process.env.CODEX_GEMINI_IDLE_MS = prevIdle;
  });

  const { client, threadId } = await startLiveGeminiThread(t, 'bridge-gemini-idle-live-');
  const warnings = [];
  let sawBridgeCheckIn = false;
  let terminal;
  const updates = on(client.lines, 'line', { signal: AbortSignal.timeout(90000) });
  try {
    await client.call('turn/start', {
      threadId,
      input: [{
        type: 'text',
        text: 'Use run_command with WaitMsBeforeAsync=500 to run `sleep 600`. Once run_command moves it to the background, reply with "Waiting for sleep 600" and stop calling tools.',
      }],
    });
    for await (const [line] of updates) {
      const message = JSON.parse(line);
      if (message.method === 'warning') warnings.push(message.params.message);
      if (message.method === 'item/completed' && message.params.item.type === 'userMessage' &&
          message.params.item.content?.[0]?.text?.startsWith('[bridge] ')) {
        sawBridgeCheckIn = true;
      }
      if (message.method === 'turn/completed') {
        terminal = message.params.turn;
        break;
      }
    }
  } finally { await updates.return(); }

  assert.equal(terminal.status, 'completed', JSON.stringify(terminal.error));
  assert.equal(sawBridgeCheckIn, true);
  assert.ok(warnings.some(m => /^Gemini produced no output for \d+s\. It may be waiting on a background command\. Sending it a check-in prompt\.$/.test(m)),
    'Expected idle check-in warning, got: ' + JSON.stringify(warnings));
});

test('stock app-server client warns on Esc during Gemini /goal and injects goal-state developer note on switch to Claude', {
  skip: process.env.CODEX_AGY_LIVE !== '1', timeout: 180000,
}, async t => {
  const claudeCalls = [];
  const { client, thread, threadId, claudeId } = await startLiveGeminiThread(t, 'bridge-gemini-goal-pause-note-', {
    async *onClaude(_model, context) {
      claudeCalls.push(context);
      yield {
        type: 'done',
        reason: 'stop',
        message: {
          content: [{ type: 'text', text: 'Noted paused goal.' }],
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        },
      };
    },
  });

  const warnings = [];
  let goalTurnId = null;
  let interrupted = false;
  let terminal;
  const updates = on(client.lines, 'line', { signal: AbortSignal.timeout(120000) });
  try {
    await client.call('thread/goal/set', {
      threadId,
      objective: 'Run sleep 10 in the foreground first, then write a summary before completing.',
      status: 'active',
      origin: 'user',
    });
    for await (const [line] of updates) {
      const message = JSON.parse(line);
      if (message.method === 'warning') warnings.push(message.params.message);
      if (message.method === 'turn/started') goalTurnId = message.params.turn.id;
      if (!interrupted && goalTurnId &&
          (message.method === 'item/agentMessage/delta' ||
           (message.method === 'item/started' && ['commandExecution', 'dynamicToolCall'].includes(message.params.item.type)))) {
        interrupted = true;
        await client.call('turn/interrupt', { threadId, turnId: goalTurnId });
      }
      if (message.method === 'turn/completed') {
        terminal = message.params.turn;
        break;
      }
    }
  } finally { await updates.return(); }

  assert.equal(interrupted, true);
  assert.equal(terminal.status, 'interrupted', JSON.stringify(terminal.error));
  const pauseWarnings = warnings.filter(m => m.startsWith('Gemini goal paused ('));
  assert.equal(pauseWarnings.length, 1, 'Expected one pause warning, got: ' + JSON.stringify(warnings));
  assert.match(pauseWarnings[0], /^Gemini goal paused \(\d+ tokens, \d+m\d\ds\)\. Use \/goal resume to continue\.$/);

  const fetched = await client.call('thread/goal/get', { threadId });
  assert.equal(fetched.goal.status, 'paused');

  await client.call('thread/settings/update', { threadId, model: claudeId, effort: 'low' });
  const rollout = readFileSync(thread.path, 'utf8');
  assert.match(rollout, /"role":"developer"/);
  assert.match(rollout, /Goal state: a Gemini goal on this thread is paused\. Objective: Run sleep 10 in the foreground first/);

  const claudeUpdates = on(client.lines, 'line', { signal: AbortSignal.timeout(30000) });
  try {
    await client.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'What is the goal state?', text_elements: [] }],
    });
    for await (const [line] of claudeUpdates) {
      const message = JSON.parse(line);
      if (message.method === 'turn/completed') {
        assert.equal(message.params.turn.status, 'completed', JSON.stringify(message.params.turn.error));
        break;
      }
    }
  } finally { await claudeUpdates.return(); }

  assert.equal(claudeCalls.length, 1);
  assert.ok(
    claudeCalls[0].messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes('Goal state: a Gemini goal on this thread is paused.')),
    'Expected Claude context to contain goal-state note',
  );
});
