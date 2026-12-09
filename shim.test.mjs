import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once, on } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { connectCodex } from './adapters/codex/index.mjs';
import { listenShim } from './session/shim.mjs';
import { randomUUID } from 'node:crypto';
import { sharedGeminiRuntime } from './session/control.mjs';
import { askQuestion } from './session/questions.mjs';
import { geminiRouting } from './session/gemini-router.mjs';
import { readState, updateThreadState } from './session/sync.mjs';
import { selectModel } from './adapters/agy/models.mjs';
import { shimLaunch } from './session/router.mjs';

test('launcher preserves backend approval policy and never attaches a noninteractive command', () => {
  const args = ['-a', 'on-request', '-s', 'read-only', '-m', 'openai/test'];
  const launch = shimLaunch([...args, 'resume', '--last'], true, true, 'anthropic/test');
  assert.deepEqual(launch.backend, ['-c', 'model="openai/test"', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="on-request"']);
  assert.deepEqual(launch.client, ['-m', 'openai/test', 'resume', '--last']);
  assert.equal(shimLaunch([...args, 'exec', 'prompt'], true, true), undefined);
  assert.equal(shimLaunch([], true, false), undefined);
  assert.equal(shimLaunch([], false, true), undefined);
});

test('server requests and late answers stay on their owning connection', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-rpc-'));
  const path = join(dir, 'rpc');
  const fixture = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', line => {
      const message = JSON.parse(line);
      console.log(message.method === 'fixture/request' ? JSON.stringify(message.params) : line);
    });
  `;
  const close = await listenShim(path, ['-e', fixture], {}, process.execPath);
  t.after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });
  async function connect() {
    const socket = new WebSocket(`ws+unix://${path}:/rpc`);
    await once(socket, 'open');
    const messages = on(socket, 'message');
    return { socket, next: async () => JSON.parse((await messages.next()).value[0]) };
  }
  const first = await connect();
  const second = await connect();
  for (const method of ['item/fileChange/requestApproval', 'item/tool/requestUserInput',
    'mcpServer/elicitation/request', 'future/request']) {
    const request = { method, id: 1, params: { threadId: 'first' } };
    first.socket.send(JSON.stringify({ method: 'fixture/request', params: request }));
    assert.deepEqual(await first.next(), request);
    const resolution = { method: 'serverRequest/resolved', params: { requestId: 1 } };
    first.socket.send(JSON.stringify({ method: 'fixture/request', params: resolution }));
    assert.deepEqual(await first.next(), resolution);
    const other = { ...request, params: { threadId: 'second' } };
    second.socket.send(JSON.stringify({ method: 'fixture/request', params: other }));
    assert.deepEqual(await second.next(), other);
    const late = { id: 1, result: { decision: 'accept' } };
    first.socket.send(JSON.stringify(late));
    const rejected = { id: 1, error: { code: -32000, message: 'cancelled' } };
    second.socket.send(JSON.stringify(rejected));
    assert.deepEqual(await second.next(), rejected);
    assert.deepEqual(await first.next(), late);
  }
  const review = { id: 'review', method: 'review/start', params: { threadId: 'second' } };
  second.socket.send(JSON.stringify(review, null, 2));
  assert.deepEqual(await second.next(), review);
});

test('an unavailable backend log leaves the connection usable and records a warning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-log-'));
  const path = join(dir, 'rpc');
  const warnings = join(dir, 'warnings');
  const close = await listenShim(path, ['-e', 'process.stdin.pipe(process.stdout)'],
    { logFile: dir, env: { CODEX_PI_WARNINGS_FILE: warnings } }, process.execPath);
  t.after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });
  const socket = new WebSocket(`ws+unix://${path}:/rpc`);
  await once(socket, 'open');
  const response = once(socket, 'message');
  socket.send('{"id":1}');
  assert.equal((await response)[0].toString(), '{"id":1}');
  assert.match(await readFile(warnings, 'utf8'), /Cannot open backend log/);
});

for (const unsubscribe of [false, true]) test(
  unsubscribe ? 'unsubscribe cancels queued compaction' : 'compaction waits for Gemini sync before native history recovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-compact-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const naming = Promise.withResolvers();
  const started = Promise.withResolvers();
  const events = [];
  let turnId;
  const router = geminiRouting({ backend: { families: [{ model, ids: { low: 'neon-low' } }] }, dir,
    send: message => { events.push(message.method); if (message.method === 'turn/started') turnId = message.params.turn.id; },
    call: async method => {
      if (method === 'thread/unsubscribe') return {};
      if (method === 'skills/list') return { data: [] };
      assert.equal(method, 'thread/name/set');
      started.resolve();
      return naming.promise;
    } });
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });
  router.opened('thread/start', { model }, { thread: { id, path: join(dir, 'rollout') }, cwd: dir });
  await router.handle({ id: 1, method: 'turn/start', params: { threadId: id, input: [{ type: 'text', text: 'hello' }] } });
  await started.promise;
  const count = events.length;
  await assert.rejects(router.handle({ id: 5, method: 'turn/start',
    params: { threadId: id, model, input: [{ type: 'text', text: 'busy' }] } }), /already active/);
  assert.equal(events.length, count);
  // The TUI queues input only for activeTurnNotSteerable. A steer for another turn must fail without it.
  await assert.rejects(router.handle({ id: 6, method: 'turn/steer', params: { threadId: id, expectedTurnId: 'ended' } }),
    error => error.code === -32600 && error.data === undefined);
  await assert.rejects(router.handle({ id: 7, method: 'turn/steer', params: { threadId: id, expectedTurnId: turnId } }),
    error => error.code === -32600 && error.data.codexErrorInfo.activeTurnNotSteerable.turnKind === 'review');
  for (const method of ['thread/inject_items', 'thread/shellCommand', 'thread/settings/update', 'turn/settings/update', 'thread/fork', 'thread/revert', 'thread/goal/set', 'thread/goal/clear']) {
    await assert.rejects(router.handle({ id: 4, method, params: { threadId: id } }), /active Gemini turn/);
  }
  const compact = router.handle({ id: 2, method: 'thread/compact/start', params: { threadId: id } })
    .then(handled => { events.push('compact'); return handled; });
  await new Promise(resolve => setImmediate(resolve));
  const forwardedEarly = events.includes('compact');
  const leaving = unsubscribe && router.handle({ id: 3, method: 'thread/unsubscribe', params: { threadId: id } });
  naming.reject(new Error('fixture turn interrupted'));
  if (unsubscribe) {
    await assert.rejects(compact, /unsubscribed/);
    assert.equal(await leaving, true);
    return;
  }
  assert.equal(await compact, false);
  assert.deepEqual(readState(dir, id).segments, []);
  assert.equal(forwardedEarly, false);
  assert.deepEqual(events.slice(-2), ['turn/completed', 'compact']);
});

test('Gemini model listing retains pagination and other provider filters pass through', async () => {
  const calls = [];
  const router = geminiRouting({ dir: '/unused', send: () => {}, call: async (method, params) => calls.push(params) });
  for (const provider of ['antigravity', 'openai']) {
    const handled = await router.handle({ id: 1, method: 'model/list', params: { modelProvider: provider, cursor: 'page2', limit: 2 } });
    assert.equal(handled, provider === 'antigravity');
  }
  assert.deepEqual(calls, [{ modelProvider: null, cursor: 'page2', limit: 2 }]);
});

test('the default config read matches the provider of the last opened thread', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const model = 'gemini/gemini-4-neon';
  const replies = [];
  const shared = sharedGeminiRuntime();
  const router = geminiRouting({ backend: { families: [{ model, ids: { low: 'low' } }] }, dir, shared,
    send: message => replies.push(message), async call() { return { config: { model_provider: 'pi_claude', model: 'x' } }; } });
  const read = async params => {
    const handled = await router.handle({ id: replies.length, method: 'config/read', params });
    return handled ? replies.at(-1).result.config.model_provider : 'forwarded';
  };
  const helperOpen = (method, params, thread) => router.opened(method, params, { thread: { id: randomUUID(), ...thread }, model: 'openai/test' });
  try {
    const geminiThread = randomUUID();
    assert.equal(await read({ includeLayers: false, cwd: null }), 'forwarded');
    await router.handle({ id: 'save', method: 'config/batchWrite', params: { edits: [{ keyPath: 'model', value: model }] } });
    router.opened('thread/start', {}, { thread: { id: geminiThread }, model: 'openai/test' });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'antigravity');
    assert.equal(await read({ includeLayers: false, cwd: '/project' }), 'forwarded');
    helperOpen('thread/start', { ephemeral: true, threadSource: 'feature:thread_title' }, { ephemeral: true });
    helperOpen('thread/fork', { experimentalPredictionMode: true }, { ephemeral: true });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'antigravity');
    helperOpen('thread/resume', {}, { threadSource: 'subagent' });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'forwarded');
    router.opened('thread/resume', {}, { thread: { id: geminiThread }, model: 'openai/test' });
    helperOpen('thread/fork', { ephemeral: true, threadSource: 'side' }, { ephemeral: true, threadSource: 'side' });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'forwarded');
    router.opened('thread/resume', {}, { thread: { id: geminiThread }, model: 'openai/test' });
    await router.handle({ id: 'switch', method: 'thread/settings/update', params: { threadId: geminiThread, model: 'openai/test' } });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'forwarded');
    await router.handle({ id: 'switch', method: 'thread/settings/update', params: { threadId: geminiThread, model } });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'antigravity');
    const other = () => {};
    shared.subscribe(geminiThread, other);
    await router.handle({ id: 'leave', method: 'thread/unsubscribe', params: { threadId: geminiThread } });
    assert.equal(await read({ cwd: null }), 'forwarded');
    shared.detach(geminiThread, other);
    router.opened('thread/start', { model: 'openai/test' }, { thread: { id: randomUUID() }, model: 'openai/test' });
    assert.equal(await read({ includeLayers: false, cwd: null }), 'forwarded');
  } finally { await router.close(); await shared.close(); }
});

test('the direct path resolves permission config and flags like the shared service', () => {
  // Config overrides reach the thread policy, and a dedicated flag wins in either order.
  for (const args of [['-c', 'sandbox_mode="read-only"', '-s', 'workspace-write'], ['-s', 'workspace-write', '-c', 'sandbox_mode=read-only']]) {
    const launch = shimLaunch(args, true, true, 'anthropic/test');
    assert.deepEqual(launch.policy, { sandbox: 'workspace-write' });
    assert.deepEqual(launch.backend.slice(2), ['-c', 'sandbox_mode="workspace-write"']);
  }
  assert.deepEqual(shimLaunch(['-c', 'approval_policy=never'], true, true, 'anthropic/test').policy, { approval: 'never' });
  for (const args of [['--yolo', '-s', 'read-only'], ['-s', 'read-only', '--yolo']]) {
    assert.deepEqual(shimLaunch(args, true, true, 'anthropic/test').policy, { sandbox: 'danger-full-access', approval: 'never' });
  }
  for (const args of [['-s', 'read-only', '-s', 'danger-full-access'], ['--yolo', '-a', 'on-request']]) {
    assert.throws(() => shimLaunch(args, true, true, 'anthropic/test'), /Repeated|cannot be combined/);
  }
});

test('both bypass aliases set the Codex sandbox and approval policy', () => {
  for (const flag of ['--yolo', '--dangerously-bypass-approvals-and-sandbox']) {
    assert.deepEqual(shimLaunch([flag], true, true, 'anthropic/test').backend.slice(2),
      ['-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"']);
  }
});

test('resume validates saved models and honors an explicit native selection under the writer lock', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const threadId = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const families = [{ model, ids: { low: 'low', high: 'high' } }];
  const base = { thread: { id: threadId }, model: 'openai/test' };
  const setup = { backend: { families }, dir, send() {}, async call() { return {}; } };
  const first = geminiRouting(setup);
  const second = geminiRouting(setup);
  try {
    first.opened('thread/start', { model, effort: 'max' }, base);
    assert.equal(selectModel(families, model, 'max').effort, 'high');
    assert.throws(() => second.opened('thread/resume', { model: base.model }, base), /Cannot own/);
    assert.equal(await second.handle({ id: 1, method: 'thread/settings/update', params: { threadId, model: base.model } }), false);
    assert.equal(readState(dir, threadId).selection.model, model);
    await first.close();
    assert.equal(second.opened('thread/resume', { model: base.model }, base).model, base.model);
    assert.equal(readState(dir, threadId).selection, null);
    await second.close();
    updateThreadState(dir, threadId, { selection: { model: 'gemini/removed' } });
    const resumed = first.opened('thread/resume', {}, base);
    assert.equal(resumed.model, 'gemini/removed');
    assert.equal(resumed.collaborationMode.settings.model, resumed.model);
    assert.equal(readState(dir, threadId).selection.model, 'gemini/removed');
    await assert.rejects(first.handle({ id: 2, method: 'turn/start',
      params: { threadId, input: [{ type: 'text', text: 'continue' }] } }), /unavailable/);
  } finally { await first.close(); await second.close(); }
});

test('pipelined turn uses the native model after a switch and receives one native settings notification', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-switch-'));
  const path = join(cwd, 'rpc');
  const id = randomUUID(), model = 'gemini/test';
  const fixture = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const send = msg => console.log(JSON.stringify(msg));
    lines.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'thread/start') send({ id, result: { model: 'native', cwd: process.cwd(), thread: { id: process.env.FIXTURE_THREAD } } });
      if (method === 'thread/settings/update') setTimeout(() => {
        send({ method:'thread/settings/updated', params:{ threadId: params.threadId, threadSettings:{model:'native'} } });
        send({ id, result: {} });
      }, 25);
      if (method === 'turn/start') send({ id, result: { routed: 'native' } });
    });
  `;
  const close = await listenShim(path, ['-e', fixture], { cwd, env: { FIXTURE_THREAD: id, CODEX_PI_STATE_KEY_FILE: join(cwd, 'key') },
    gemini: { families: [{ model, ids: { low: 'low' } }] } }, process.execPath);
  t.after(async () => { await close(); await rm(cwd, { recursive:true, force:true }); });
  const socket = new WebSocket(`ws+unix://${path}:/rpc`);
  await once(socket, 'open');
  const messages = on(socket, 'message', { signal: AbortSignal.timeout(5000) });
  const send = (id, method, params) => socket.send(JSON.stringify({id, method, params}));
  send(1, 'thread/start', { model });
  assert.equal(JSON.parse((await messages.next()).value[0]).result.model, model);
  send(2, 'thread/settings/update', {threadId:id, model:'native'});
  send(3, 'turn/start', {threadId:id});
  const settings = [];
  for await (const [raw] of messages) {
    const msg = JSON.parse(raw);
    if (msg.method === 'thread/settings/updated') settings.push(msg.params.threadSettings.model);
    if (msg.id === 3) { assert.equal(msg.result.routed, 'native'); break; }
  }
  assert.deepEqual(settings, ['native']);
});

test('a goal on a Gemini thread cannot become active, from any connection', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-goal-'));
  const path = join(cwd, 'rpc');
  const id = randomUUID(), model = 'gemini/test';
  const fixture = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const send = msg => console.log(JSON.stringify(msg));
    let goal = null;
    lines.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'thread/start') send({ id, result: { model: 'native', cwd: process.cwd(), thread: { id: process.env.FIXTURE_THREAD } } });
      if (method === 'thread/goal/get') send({ id, result: { goal } });
      if (method === 'thread/goal/set') { goal = { status: params.status ?? goal?.status ?? 'active' }; send({ id, result: { goal } }); }
    });
  `;
  const close = await listenShim(path, ['-e', fixture], { cwd, env: { FIXTURE_THREAD: id, CODEX_PI_STATE_KEY_FILE: join(cwd, 'key') },
    gemini: { families: [{ model, ids: { low: 'low' } }] } }, process.execPath);
  t.after(async () => { await close(); await rm(cwd, { recursive: true, force: true }); });
  const connect = async () => {
    const socket = new WebSocket(`ws+unix://${path}:/rpc`);
    await once(socket, 'open');
    let next = 0;
    const request = (method, params) => new Promise(resolve => {
      const id = ++next;
      socket.on('message', function listener(raw) {
        const msg = JSON.parse(raw);
        if (msg.id === id) { socket.off('message', listener); resolve(msg); }
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
    return { request, close: async () => { socket.close(); await once(socket, 'close'); } };
  };
  const owner = await connect();
  assert.equal((await owner.request('thread/start', { model })).result.model, model);
  const goalSet = async (connection, params) => connection.request('thread/goal/set', { threadId: id, ...params });
  assert.match((await goalSet(owner, { objective: 'Ship it' })).error.message, /Select a Codex or Claude model/);
  await owner.close();
  // A connection that never opened the thread still sees its Gemini selection.
  const other = await connect();
  assert.match((await goalSet(other, { objective: 'Ship it' })).error.message, /Select a Codex or Claude model/);
  assert.match((await goalSet(other, { status: 'active' })).error.message, /Select a Codex or Claude model/);
  assert.equal((await goalSet(other, { objective: 'Ship it', status: 'paused' })).result.goal.status, 'paused');
  assert.equal((await goalSet(other, { tokenBudget: 5000 })).result.goal.status, 'paused');
  assert.match((await goalSet(other, { status: 'active' })).error.message, /Select a Codex or Claude model/);
});

test('a failed resume cannot receive or answer a Gemini approval; a successful retry can', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-approval-'));
  const threadId = randomUUID(), turnId = randomUUID();
  const base = { thread: { id: threadId }, model: 'openai/test' };
  const shared = sharedGeminiRuntime();
  const events = [];
  const send = message => events.push(message);
  const router = geminiRouting({ dir, shared, backend: { families: [] }, send });
  t.after(async () => { await router.close(); await shared.close(); await rm(dir, { recursive: true, force: true }); });

  const failed = shared.stageAttach(threadId, send);
  assert.throws(() => router.opened('thread/resume', { model: 'gemini/missing' }, base), /unavailable/);
  failed(false);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const answer = askQuestion(shared.questions, shared.publish, threadId, turnId, controller.signal, 'item', 'Allow?', ['yes']);
  const [requestId] = shared.requests.keys();
  const response = { id: requestId, result: { answers: { choice: { answers: ['yes'] } } } };
  await router.handle(response);
  assert.ok(shared.questions.has(requestId));
  assert.deepEqual(events, []);

  const retry = shared.stageAttach(threadId, send);
  router.opened('thread/resume', {}, base);
  retry(true);
  assert.deepEqual(events.map(m => m.id), [requestId]);
  await router.handle(response);
  assert.equal(await answer, 'yes');
  assert.equal(events.at(-1).method, 'serverRequest/resolved');
});

test('stdio shutdown waits for the socket and for a helper left behind by the backend', { timeout: 10000 }, async t => {
  const socket = new EventEmitter();
  const closing = Promise.withResolvers();
  let group;
  Object.assign(socket, {
    send(line, done) { group = Number(line); done(); },
    close() { closing.resolve(); },
    terminate() { socket.emit('close'); },
  });
  const helper = "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);";
  const fixture = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.once('message', () => { console.log(process.pid); child.disconnect(); child.unref(); });
  `;
  const closed = connectCodex(socket, process.execPath, ['-e', fixture], {});
  t.after(() => {
    if (group > 1) {
      try { process.kill(-group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  });
  await closing.promise;
  assert.ok(group > 1);
  socket.emit('close');
  await closed;
  assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
});
