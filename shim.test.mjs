import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once, on } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { connectCodex } from './adapters/codex/index.mjs';
import { listenShim } from './session/shim.mjs';
import { sharedGeminiRuntime } from './session/control.mjs';
import { askQuestion } from './session/questions.mjs';
import { geminiRouting } from './session/gemini-router.mjs';
import { readState, updateThreadState } from './session/sync.mjs';
import { refreshGemini, selectModel } from './adapters/agy/models.mjs';
import { launchPolicy } from './session/launch-policy.mjs';
import { stopProcessGroup } from './session/process-group.mjs';
import { shimLaunch } from './session/router.mjs';

test('launcher preserves backend approval policy and never attaches a noninteractive command', () => {
  const args = ['-a', 'on-request', '-s', 'read-only', '-m', 'openai/test'];
  const launch = shimLaunch([...args, 'resume', '--last'], true, true, 'anthropic/test');
  assert.deepEqual(launch.backend, ['-c', 'model="openai/test"', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="on-request"']);
  assert.deepEqual(launch.client, ['-m', 'openai/test', 'resume', '--last']);
  assert.deepEqual(shimLaunch([], true, true, 'anthropic/test').client, ['-m', 'anthropic/test', '-C', process.cwd()]);
  assert.deepEqual(shimLaunch(['resume'], true, true, 'anthropic/test').client, ['-C', process.cwd(), 'resume']);
  assert.deepEqual(shimLaunch(['-C', '/x', 'resume'], true, true, 'anthropic/test').client, ['-C', '/x', 'resume']);
  assert.deepEqual(shimLaunch(['resume', 'abc-123'], true, true, 'anthropic/test').client, ['resume', 'abc-123']);
  assert.deepEqual(shimLaunch(['resume', '--all'], true, true, 'anthropic/test').client, ['resume', '--all']);
  assert.deepEqual(launchPolicy([]).client, ['-C', process.cwd()]);
  assert.deepEqual(launchPolicy(['resume']).client, ['-C', process.cwd(), 'resume']);
  assert.deepEqual(launchPolicy(['-C', '/x', 'resume']).client, ['-C', '/x', 'resume']);
  assert.deepEqual(launchPolicy(['resume', '--last']).client, ['resume', '--last']);
  assert.deepEqual(launchPolicy(['resume', 'abc-123']).client, ['resume', 'abc-123']);
  assert.deepEqual(launchPolicy(['resume', '--all']).client, ['resume', '--all']);
  assert.deepEqual(launchPolicy(['fork']).client, ['fork']);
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
  t.after(() => socket.close());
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
  const userClientIds = [];
  let turnId;
  const router = geminiRouting({ backend: { families: [{ model, ids: { low: 'neon-low' } }] }, dir,
    send: message => {
      events.push(message.method);
      if (message.method === 'turn/started') turnId = message.params.turn.id;
      if (message.params?.item?.type === 'userMessage') userClientIds.push([message.method, message.params.item.clientId]);
    },
    call: async method => {
      if (method === 'thread/unsubscribe') return {};
      if (method === 'skills/list') return { data: [] };
      assert.equal(method, 'thread/name/set');
      started.resolve();
      return naming.promise;
    } });
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });
  router.opened('thread/start', { model }, { thread: { id, path: join(dir, 'rollout') }, cwd: dir });
  await router.handle({ id: 1, method: 'turn/start', params: { threadId: id, clientUserMessageId: 'client-msg-1', input: [{ type: 'text', text: 'hello' }] } });
  await started.promise;
  assert.deepEqual(userClientIds, [['item/started', 'client-msg-1'], ['item/completed', 'client-msg-1']]);
  const count = events.length;
  await assert.rejects(router.handle({ id: 5, method: 'turn/start',
    params: { threadId: id, model, input: [{ type: 'text', text: 'busy' }] } }), /already active/);
  assert.equal(events.length, count);
  // The TUI queues input only for activeTurnNotSteerable. A steer for another turn must fail without it.
  await assert.rejects(router.handle({ id: 6, method: 'turn/steer', params: { threadId: id, expectedTurnId: 'ended' } }),
    error => error.code === -32600 && error.data === undefined);
  await assert.rejects(router.handle({ id: 7, method: 'turn/steer', params: { threadId: id, expectedTurnId: turnId } }),
    error => error.code === -32600 && error.data.codexErrorInfo.activeTurnNotSteerable.turnKind === 'review');
  for (const method of ['thread/inject_items', 'thread/shellCommand', 'thread/settings/update', 'thread/fork', 'thread/revert']) {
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
  t.after(() => socket.close());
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

test('stopProcessGroup waits through transient EPERM until ESRCH and rethrows persistent EPERM', async () => {
  const err = code => Object.assign(new Error('kill ' + code), { code });
  const calls = [];
  let probes = 0;
  await stopProcessGroup(4242, {
    timeoutMs: 100,
    intervalMs: 1,
    wait: async () => {},
    kill(target, sig) {
      calls.push([target, sig]);
      if (sig === 0) {
        probes++;
        if (probes === 1) throw err('EPERM');
        throw err('ESRCH');
      }
    },
  });
  assert.deepEqual(calls, [[-4242, 'SIGTERM'], [-4242, 0], [-4242, 0]]);

  await assert.rejects(
    stopProcessGroup(4242, {
      timeoutMs: 5,
      intervalMs: 1,
      wait: async () => new Promise(resolve => setTimeout(resolve, 2)),
      kill() { throw err('EPERM'); },
    }),
    { code: 'EPERM' },
  );
});

test('Gemini /goal pre-flight, activation, Leave paused edit, live pause with edits, direct /compact reject, and /goal clear', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-goal-router-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const events = [];
  const calls = [];
  let codexGoal = null;
  let turnsList = [];
  const blockTurn = Promise.withResolvers();
  const inRun = Promise.withResolvers();

  const makeRouter = (supportsGoal, sandbox = { type: 'dangerFullAccess' }, approvalPolicy = 'on-request') => {
    const router = geminiRouting({
      backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal } },
      dir,
      send: message => events.push(message),
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === 'thread/goal/get') return { goal: codexGoal };
        if (method === 'thread/turns/list') return { data: turnsList };
        if (method === 'skills/list') {
          inRun.resolve();
          await blockTurn.promise;
          return { data: [] };
        }
        if (method === 'thread/goal/set') {
          if (!codexGoal) {
            codexGoal = {
              objective: params.objective,
              tokenBudget: params.tokenBudget ?? null,
              status: params.status ?? 'active',
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1700000100,
              updatedAt: 1700000100,
            };
          } else {
            codexGoal = {
              ...codexGoal,
              ...(params.objective != null && { objective: params.objective }),
              ...(params.tokenBudget !== undefined && { tokenBudget: params.tokenBudget }),
              ...(params.status != null && { status: params.status }),
              updatedAt: codexGoal.updatedAt + 1,
            };
          }
          // Verify notification() rewrites Codex's paused event to active during activation.
          const mapped = router.notification({
            method: 'thread/goal/updated',
            params: { threadId: id, turnId: null, goal: codexGoal },
          });
          events.push({ _fromCodex: true, ...mapped });
          return { goal: codexGoal };
        }
        if (method === 'thread/goal/clear') {
          if (params._fail) throw new Error('codex clear failed');
          codexGoal = null;
          return {};
        }
        return {};
      },
    });
    router.opened('thread/start', { model }, {
      thread: { id },
      cwd: dir,
      sandbox,
      approvalPolicy,
    });
    return router;
  };

  // Pre-flight 1: unsupported agy rejects before Codex write.
  const noGoal = makeRouter(false);
  t.after(async () => { await noGoal.close(); });
  await assert.rejects(
    noGoal.handle({ id: 1, method: 'thread/goal/set', params: { threadId: id, objective: 'Do work' } }),
    /does not advertise \/goal/,
  );
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  await noGoal.close();

  // Pre-flight 2: approvalPolicy 'never' without dangerFullAccess rejects before Codex write.
  const badPolicy = makeRouter(true, { type: 'workspaceWrite' }, 'never');
  t.after(async () => { await badPolicy.close(); });
  await assert.rejects(
    badPolicy.handle({ id: 2, method: 'thread/goal/set', params: { threadId: id, objective: 'Do work' } }),
    /--yolo or on-request/,
  );
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  await badPolicy.close();

  // Pre-flight 3: active native Codex turn rejects before Codex write.
  const router = makeRouter(true);
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });
  turnsList = [{ id: 'codex-1', status: 'inProgress' }];
  await assert.rejects(
    router.handle({ id: 3, method: 'thread/goal/set', params: { threadId: id, objective: 'Do work' } }),
    /Wait for the Codex turn/,
  );
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  turnsList = [];

  codexGoal = { createdAt: 1234, tokensUsed: 90, tokenBudget: 100, status: 'budgetLimited', objective: 'Ship feature' };
  updateThreadState(dir, id, { goalUsageOffset: { createdAt: 1234, tokensUsed: 10 } });
  await assert.rejects(router.handle({ id: 'resume', method: 'thread/goal/set', params: { threadId: id, status: 'active' } }), /reached its token budget/);
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  codexGoal = null;
  updateThreadState(dir, id, { goalUsageOffset: null });

  // Activate Gemini /goal on idle thread.
  events.length = 0;
  calls.length = 0;
  assert.equal(await router.handle({
    id: 10,
    method: 'thread/goal/set',
    params: { threadId: id, objective: 'Ship feature', tokenBudget: 50000, status: 'active', origin: 'user' },
  }), true);
  await inRun.promise;

  // Codex received paused + origin: 'automatic' (never origin: 'user').
  const setCall = calls.find(c => c.method === 'thread/goal/set');
  assert.equal(setCall.params.status, 'paused');
  assert.equal(setCall.params.origin, 'automatic');
  // Codex's paused notification during activation was rewritten to active (zero flicker).
  const rewritten = events.find(e => e._fromCodex && e.method === 'thread/goal/updated');
  assert.equal(rewritten.params.goal.status, 'active');
  // Reply to thread/goal/set has { goal } (not { turn }), and goal notification has turnId: null.
  const reply10 = events.find(e => e.id === 10);
  assert.equal(reply10.result.goal.status, 'active');
  assert.equal(reply10.result.turn, undefined);
  const directUpdate = events.find(e => !e._fromCodex && e.method === 'thread/goal/updated');
  assert.equal(directUpdate.params.turnId, null);

  // Direct-mode /compact is rejected immediately during an active Gemini goal.
  await assert.rejects(
    router.handle({ id: 11, method: 'thread/compact/start', params: { threadId: id } }),
    /active Gemini turn/,
  );
  // thread/goal/clear is rejected while running.
  await assert.rejects(
    router.handle({ id: 12, method: 'thread/goal/clear', params: { threadId: id } }),
    /active Gemini turn/,
  );

  // Live /goal pause with accompanying objective/tokenBudget edits aborts, awaits done, and applies edits.
  const pausing = router.handle({
    id: 13,
    method: 'thread/goal/set',
    params: { threadId: id, status: 'paused', objective: 'Updated objective', tokenBudget: 75000 },
  });
  blockTurn.reject(new Error('aborted'));
  assert.equal(await pausing, true);
  const reply13 = events.find(e => e.id === 13);
  assert.equal(reply13.result.goal.status, 'paused');
  assert.equal(reply13.result.goal.objective, 'Updated objective');
  assert.equal(reply13.result.goal.tokenBudget, 75000);
  assert.equal(readState(dir, id).goalRun, null);

  // /goal edit "Leave paused" (status == null on existing paused goal) does NOT activate Gemini and uses origin: 'automatic'.
  calls.length = 0;
  assert.equal(await router.handle({
    id: 14,
    method: 'thread/goal/set',
    params: { threadId: id, objective: 'Edited while paused', origin: 'user' },
  }), true);
  assert.equal(router.isRunning(id), false);
  const editCall = calls.find(c => c.method === 'thread/goal/set');
  assert.equal(editCall.params.origin, 'automatic');
  assert.equal(codexGoal.objective, 'Edited while paused');

  // thread/goal/clear forwards to Codex first: if Codex fails, local state stays intact.
  updateThreadState(dir, id, {
    goalUsageOffset: { createdAt: 1700000100, tokensUsed: 300, timeUsedSeconds: 10, lastAccountedTurnId: 't-old' },
  });
  await assert.rejects(
    router.handle({ id: 15, method: 'thread/goal/clear', params: { threadId: id, _fail: true } }),
    /codex clear failed/,
  );
  assert.equal(readState(dir, id).goalUsageOffset.tokensUsed, 300);

  // Unattached connection cannot bypass Gemini routing via thread/goal/set or thread/goal/clear.
  const unattached = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal: true } },
    dir,
    send: () => {},
    call: async () => { throw new Error('must not forward unattached goal write to Backend A'); },
  });
  t.after(async () => { await unattached.close(); });
  await assert.rejects(
    unattached.handle({ id: 99, method: 'thread/goal/set', params: { threadId: id, objective: 'Bypass', status: 'active' } }),
    /Resume the Codex thread before updating its goal/,
  );
  await assert.rejects(
    unattached.handle({ id: 100, method: 'thread/goal/clear', params: { threadId: id } }),
    /Resume the Codex thread before updating its goal/,
  );

  // When Codex clear succeeds, local goalUsageOffset and goalRun are cleared.
  assert.equal(await router.handle({ id: 16, method: 'thread/goal/clear', params: { threadId: id } }), true);
  assert.equal(readState(dir, id).goalUsageOffset, null);
  assert.equal(readState(dir, id).goalRun, null);
});

test('model switching guards active Codex goals and reconciles stale Gemini goal runs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-goal-switch-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const calls = [];
  let codexGoal = { objective: 'Native goal', status: 'active', tokensUsed: 10, timeUsedSeconds: 5, createdAt: 1700000200, updatedAt: 1700000200 };
  let goalsEnabled = false;
  let turnsList = [{ id: 'native-1', status: 'inProgress' }];

  const router = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal: true } },
    dir,
    send: () => {},
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/goal/get') {
        if (!goalsEnabled) throw new Error('goals feature is disabled');
        return { goal: codexGoal };
      }
      if (method === 'thread/turns/list') return { data: turnsList };
      if (method === 'thread/goal/set') {
        codexGoal = { ...codexGoal, ...params };
        return { goal: codexGoal };
      }
      return {};
    },
  });
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });

  router.opened('thread/start', {}, { thread: { id }, model: 'anthropic/claude', cwd: dir });

  await router.handle({ id: 'disabled', method: 'thread/settings/update', params: { threadId: id, model } });
  assert.equal(readState(dir, id).selection.model, model);
  await router.handle({ id: 'back', method: 'thread/settings/update', params: { threadId: id, model: 'anthropic/claude' } });
  goalsEnabled = true;

  // Claude -> Gemini rejected while native goal turn is inProgress.
  await assert.rejects(
    router.handle({ id: 1, method: 'thread/settings/update', params: { threadId: id, model } }),
    /Finish or pause the active Codex goal/,
  );

  // Invalid Gemini model switch must NOT pause Codex's active goal.
  turnsList = [{ id: 'native-1', status: 'completed' }];
  calls.length = 0;
  await assert.rejects(
    router.handle({ id: 20, method: 'thread/settings/update', params: { threadId: id, model: 'gemini/unavailable' } }),
    /unavailable/,
  );
  assert.equal(codexGoal.status, 'active');
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);

  // When idle, Claude -> Gemini pauses Codex goal with origin: 'automatic' and switches.
  assert.equal(await router.handle({ id: 2, method: 'thread/settings/update', params: { threadId: id, model } }), true);
  assert.equal(codexGoal.status, 'paused');
  assert.equal(calls.find(c => c.method === 'thread/goal/set').params.origin, 'automatic');

  // Seed a stale goalRun with saved completed display turn containing <!-- GOAL_COMPLETE --> and goalDirty: true.
  const turnId = randomUUID();
  updateThreadState(dir, id, {
    goalRun: { turnId, startedAt: 1000, liveTokens: 450, codexCreatedAt: codexGoal.createdAt, pendingStatus: null },
    segments: [{
      agyConversationId: randomUUID(),
      afterCodexTurnId: null,
      cwd: dir,
      importedStepCount: 0,
      syncedStepCount: 2,
      goalDirty: true,
      display: [{
        turnId,
        turn: { id: turnId, status: 'completed', durationMs: 4200, items: [{ type: 'agentMessage', text: 'Done <!-- GOAL_COMPLETE -->' }] },
      }],
    }],
  });

  // Gemini -> Claude reconciles stale goalRun (writes complete, clears goalDirty & goalRun, accounts offset) and clears only selection.
  calls.length = 0;
  assert.equal(await router.handle({ id: 3, method: 'thread/settings/update', params: { threadId: id, model: 'anthropic/claude' } }), true);
  assert.equal(codexGoal.status, 'complete');
  const after = readState(dir, id);
  assert.equal(after.selection, null);
  assert.equal(after.goalRun, null);
  assert.equal(after.segments[0].goalDirty, undefined);
  assert.deepEqual(after.goalUsageOffset, {
    createdAt: codexGoal.createdAt,
    tokensUsed: 450,
    timeUsedSeconds: 4,
    lastAccountedTurnId: turnId,
  });

  // Stale goalRun reconciliation does NOT overwrite Codex goal if plain Codex changed its status or createdAt.
  const staleTurn2 = randomUUID();
  updateThreadState(dir, id, {
    goalRun: { turnId: staleTurn2, startedAt: 1000, liveTokens: 100, codexCreatedAt: codexGoal.createdAt, pendingStatus: 'paused' },
  });
  calls.length = 0;
  await router.reconcileGoalRun(id);
  // Codex goal is already 'complete' (!== 'paused'), so thread/goal/set must NOT be called.
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  assert.equal(readState(dir, id).goalRun, null);

  // Non-end_turn stopReason (e.g. max_tokens) with GOAL_COMPLETE text fails closed to paused + goalDirty: true.
  const staleTurnMax = randomUUID();
  codexGoal = { ...codexGoal, status: 'paused' };
  updateThreadState(dir, id, {
    goalRun: { turnId: staleTurnMax, startedAt: 1000, liveTokens: 80, codexCreatedAt: codexGoal.createdAt, pendingStatus: null },
    segments: [{
      agyConversationId: randomUUID(), afterCodexTurnId: null, cwd: dir, importedStepCount: 0, syncedStepCount: 1, goalDirty: true,
      display: [{
        turnId: staleTurnMax, stopReason: 'max_tokens',
        turn: { id: staleTurnMax, status: 'completed', durationMs: 1000, items: [{ type: 'agentMessage', text: '<!-- GOAL_COMPLETE -->' }] },
      }],
    }],
  });
  await router.reconcileGoalRun(id);
  assert.equal(codexGoal.status, 'paused');
  assert.equal(readState(dir, id).segments[0].goalDirty, true);

  // Stale goalRun with pendingSync must NOT touch Codex.
  const staleTurn3 = randomUUID();
  codexGoal = { ...codexGoal, status: 'paused' };
  updateThreadState(dir, id, {
    goalRun: { turnId: staleTurn3, startedAt: 1000, liveTokens: 50, codexCreatedAt: codexGoal.createdAt, pendingStatus: 'complete' },
    segments: [{ ...after.segments[0], pendingSync: { batch: 'b1', items: [], keys: [] } }],
  });
  calls.length = 0;
  await router.reconcileGoalRun(id);
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  assert.equal(readState(dir, id).goalRun.turnId, staleTurn3);
});

test('cold resume holds thread/goal/updated until after reconcile, keeps native model on active Codex goal, and fork deferGoalContinuation pauses Gemini fork', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-goal-resume-'));
  const path = join(cwd, 'rpc');
  const dir = join(cwd, 'threads');
  await mkdir(dir);
  const id1 = randomUUID(), id2 = randomUUID(), forkId = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const staleTurnId = randomUUID();

  // Thread 1: paused Codex goal with stale bridge goalRun awaiting reconciliation.
  updateThreadState(dir, id1, {
    selection: { model, effort: 'low' },
    goalRun: { turnId: staleTurnId, startedAt: 1000, liveTokens: 300, codexCreatedAt: 1700000500, pendingStatus: 'complete' },
    segments: [{
      agyConversationId: randomUUID(), afterCodexTurnId: null, cwd, importedStepCount: 0, syncedStepCount: 1,
      display: [{ turnId: staleTurnId, turn: { id: staleTurnId, status: 'completed', durationMs: 2000, items: [{ type: 'agentMessage', text: '<!-- GOAL_COMPLETE -->' }] } }],
    }],
  });
  // Thread 2: saved Gemini selection, but Codex goal is active on cold resume.
  updateThreadState(dir, id2, { selection: { model, effort: 'low' } });

  const fixture = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const send = msg => console.log(JSON.stringify(msg));
    const goals = {
      [process.env.ID1]: { objective: 'Goal 1', status: 'paused', tokensUsed: 50, timeUsedSeconds: 1, createdAt: 1700000500, updatedAt: 1700000500 },
      [process.env.ID2]: { objective: 'Goal 2', status: 'active', tokensUsed: 10, timeUsedSeconds: 1, createdAt: 1700000600, updatedAt: 1700000600 },
      [process.env.FORK_ID]: { objective: 'Forked active', status: 'active', tokensUsed: 10, timeUsedSeconds: 1, createdAt: 1700000600, updatedAt: 1700000600 },
    };
    lines.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'thread/resume') {
        const tid = params.threadId;
        send({ id, result: { model: 'anthropic/claude', cwd: process.cwd(), thread: { id: tid, path: process.cwd() + '/rollout-' + tid, turns: [] } } });
        // Immediately emit snapshot right after thread/resume reply (matching real Codex 0.174.0).
        send({ method: 'thread/goal/updated', params: { threadId: tid, turnId: null, goal: goals[tid] } });
      } else if (method === 'thread/goal/get') {
        send({ id, result: { goal: goals[params.threadId] ?? null } });
      } else if (method === 'thread/goal/set') {
        goals[params.threadId] = { ...goals[params.threadId], ...params };
        send({ method: 'thread/goal/updated', params: { threadId: params.threadId, turnId: null, goal: goals[params.threadId] } });
        send({ id, result: { goal: goals[params.threadId] } });
      } else if (method === 'thread/fork') {
        send({ id, result: { model: 'anthropic/claude', cwd: process.cwd(), thread: { id: process.env.FORK_ID, path: process.cwd() + '/rollout-fork', turns: [] } } });
      } else if (method === 'thread/turns/list' || method === 'thread/items/list') {
        send({ id, result: { data: [] } });
      } else if (method === 'thread/read') {
        send({ id, result: { thread: { id: params.threadId, turns: [] } } });
      }
    });
  `;
  const close = await listenShim(path, ['-e', fixture], {
    cwd,
    explicitModel: model,
    env: { ID1: id1, ID2: id2, FORK_ID: forkId, CODEX_PI_STATE_KEY_FILE: join(cwd, 'key') },
    gemini: { families: [{ model, ids: { low: 'low' } }], facts: { supportsGoal: true } },
  }, process.execPath);
  t.after(async () => { await close(); await rm(cwd, { recursive: true, force: true }); });

  const socket = new WebSocket(`ws+unix://${path}:/rpc`);
  t.after(() => socket.close());
  await once(socket, 'open');
  const received = [];
  socket.on('message', raw => received.push(JSON.parse(raw)));
  const rpc = (reqId, method, params) => {
    socket.send(JSON.stringify({ id: reqId, method, params }));
    return new Promise(resolve => {
      const check = () => {
        const idx = received.findIndex(m => m.id === reqId);
        if (idx >= 0) resolve(received[idx]);
        else setTimeout(check, 10);
      };
      check();
    });
  };

  // Resume thread 1: thread/resume reply MUST arrive BEFORE the held thread/goal/updated,
  // and the held update must reflect reconciled status ('complete') + projected tokens (50 + 300 = 350).
  const res1 = await rpc(1, 'thread/resume', { threadId: id1, excludeTurns: true });
  assert.equal(res1.result.model, model);
  await new Promise(resolve => setTimeout(resolve, 40));
  const reply1Idx = received.findIndex(m => m.id === 1);
  const goalUpdate1Idx = received.findIndex(m => m.method === 'thread/goal/updated' && m.params.threadId === id1);
  assert.ok(reply1Idx >= 0 && goalUpdate1Idx > reply1Idx);
  assert.equal(received[goalUpdate1Idx].params.goal.status, 'complete');
  assert.equal(received[goalUpdate1Idx].params.goal.tokensUsed, 350);

  // Resume thread 2 with active Codex goal (even with explicitModel / saved Gemini selection):
  // keeps native model and emits a warning.
  const res2 = await rpc(2, 'thread/resume', { threadId: id2, excludeTurns: true });
  assert.equal(res2.result.model, 'anthropic/claude');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(received.some(m => m.method === 'warning' && m.params.threadId === id2 && /active Codex goal/.test(m.params.message)));

  // Fork with deferGoalContinuation: true opened on Gemini pauses the copied active goal with origin: 'automatic'
  // and holds thread/goal/updated until AFTER the thread/fork reply is delivered.
  const res3 = await rpc(3, 'thread/fork', { threadId: id2, model, deferGoalContinuation: true });
  assert.equal(res3.result.model, model);
  await new Promise(resolve => setTimeout(resolve, 40));
  const reply3Idx = received.findIndex(m => m.id === 3);
  const forkGoalUpdateIdx = received.findIndex(m => m.method === 'thread/goal/updated' && m.params.threadId === forkId);
  assert.ok(reply3Idx >= 0 && forkGoalUpdateIdx > reply3Idx);
  assert.equal(received[forkGoalUpdateIdx].params.goal.status, 'paused');
  const forkGoal = await rpc(4, 'thread/goal/get', { threadId: forkId });
  assert.equal(forkGoal.result.goal.status, 'paused');
});

test('sharedGeminiRuntime syncDetachTimer handles detach, subscribe cancel, failed stageAttach, early-return stageAttach, and turnId match', async t => {
  const shared = sharedGeminiRuntime('/unused', { detachGraceMs: 40 });
  t.after(() => shared.close());
  const threadId = randomUUID();
  const clientA = () => {};
  const clientB = () => {};

  const c1 = new AbortController();
  shared.running.set(threadId, { id: 'turn-1', isGoal: true, controller: c1 });
  shared.subscribe(threadId, clientA);
  // Early-return stageAttach for already-subscribed client must NOT increment pendingAttaches.
  assert.equal(shared.stageAttach(threadId, clientA), undefined);

  // Detach last subscriber -> starts grace timer; re-subscribing before 40ms cancels it.
  shared.detach(threadId, clientA);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(c1.signal.aborted, false);
  shared.subscribe(threadId, clientA);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(c1.signal.aborted, false);

  // Detach while clientB stages an attach that fails -> finishAttach(false) restarts grace timer and aborts turn-1.
  const finishB = shared.stageAttach(threadId, clientB);
  shared.detach(threadId, clientA);
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal(c1.signal.aborted, false);
  finishB(false);
  // Calling finishB again is idempotent.
  finishB(false);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(c1.signal.aborted, true);

  // Timer bound to turn-2 must NOT abort a replacement turn-3.
  const c2 = new AbortController();
  const c3 = new AbortController();
  shared.running.set(threadId, { id: 'turn-2', isGoal: true, controller: c2 });
  shared.syncDetachTimer(threadId);
  shared.running.set(threadId, { id: 'turn-3', isGoal: true, controller: c3 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(c3.signal.aborted, false);
  shared.running.delete(threadId);
});

test('Gemini /goal sync failure preserves pendingStatus=complete on GOAL_COMPLETE and live pause rejects unsaved edits when terminal remains', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-goal-syncfail-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const rolloutPath = join(root, 'rollout.jsonl');
  await writeFile(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  const model = 'gemini/gemini-4-neon';
  const fakeAgy = join(root, 'fake-agy');
  const agyScript = `#!/usr/bin/env node
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
      else if (method === 'session/new') console.log(JSON.stringify({ id, result: { sessionId: '${randomUUID()}' } }));
      else if (method === 'session/set_model') console.log(JSON.stringify({ id, result: {} }));
      else if (method === 'session/prompt') {
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All finished <!-- GOAL_COMPLETE -->' } } } }));
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 222 } } }));
        console.log(JSON.stringify({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 222 } } }));
      }
    });
  `;
  await writeFile(fakeAgy, agyScript, { mode: 0o700 });
  const binaryHash = createHash('sha256').update(agyScript).digest('hex');

  const events = [];
  const codexSetStatuses = [];
  const completed = Promise.withResolvers();
  let codexGoal = null;
  const router = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { binary: fakeAgy, binaryHash, supportsGoal: true } },
    dir,
    ownerId: randomUUID(),
    send: message => {
      events.push(message);
      if (message.method === 'turn/completed') completed.resolve(message.params.turn);
    },
    call: async (method, params) => {
      if (method === 'skills/list') return { data: [] };
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/goal/get') return { goal: codexGoal };
      if (method === 'thread/goal/set') {
        codexSetStatuses.push(params.status);
        codexGoal = {
          objective: params.objective ?? codexGoal?.objective,
          tokenBudget: params.tokenBudget ?? null,
          status: params.status ?? 'paused',
          tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1700000900, updatedAt: 1700000900,
        };
        return { goal: codexGoal };
      }
      return {};
    },
  });
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });
  router.opened('thread/start', { model }, { thread: { id, path: rolloutPath }, cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });

  // session/new returns a random conversationId with no DB file -> exportConversation inside syncGeminiTurn fails (syncFailed = true).
  await router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: id, objective: 'Complete then fail sync', status: 'active' } });
  const doneTurn = await completed.promise;

  // Turn completed with sync error, Codex did NOT receive a second thread/goal/set,
  // goalRun preserved true pendingStatus = 'complete' and liveTokens = 222, and local notification showed paused.
  assert.equal(doneTurn.status, 'failed');
  assert.match(doneTurn.error.message, /Gemini history sync failed/);
  assert.deepEqual(codexSetStatuses, ['paused']);
  const state = readState(dir, id);
  assert.equal(state.goalRun.pendingStatus, 'complete');
  assert.equal(state.goalRun.liveTokens, 222);
  const localUpdates = events.filter(e => e.method === 'thread/goal/updated');
  assert.equal(localUpdates.at(-1).params.goal.status, 'paused');

  // Verify live /goal pause with edits rejects cleanly instead of dropping edits when terminal remains after active.done.
  const id2 = randomUUID();
  const fakeBlock = join(root, 'fake-agy-block');
  const blockScript = `#!/usr/bin/env node
    let activeId;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
      else if (method === 'session/new') console.log(JSON.stringify({ id, result: { sessionId: '${randomUUID()}' } }));
      else if (method === 'session/set_model') console.log(JSON.stringify({ id, result: {} }));
      else if (method === 'session/prompt') {
        activeId = id;
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } }));
      } else if (method === 'session/cancel' && activeId !== undefined) {
        console.log(JSON.stringify({ id: activeId, result: { stopReason: 'cancelled', usage: { totalTokens: 10 } } }));
      }
    });
  `;
  await writeFile(fakeBlock, blockScript, { mode: 0o700 });
  const blockHash = createHash('sha256').update(blockScript).digest('hex');
  const rollout2 = join(root, 'rollout2.jsonl');
  await writeFile(rollout2, JSON.stringify({ type: 'session_meta', payload: { id: id2 } }) + '\n');
  const sawOutput = Promise.withResolvers();
  const router2 = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { binary: fakeBlock, binaryHash: blockHash, supportsGoal: true } },
    dir,
    ownerId: randomUUID(),
    send: message => { if (message.method === 'item/agentMessage/delta') sawOutput.resolve(); },
    call: async (method, params) => {
      if (method === 'skills/list') return { data: [] };
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/goal/get') return { goal: codexGoal };
      if (method === 'thread/goal/set') {
        codexGoal = { objective: params.objective ?? 'orig', tokenBudget: null, status: params.status ?? 'paused', tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1700000999, updatedAt: 1700000999 };
        return { goal: codexGoal };
      }
      return {};
    },
  });
  t.after(async () => { await router2.close(); });
  router2.opened('thread/start', { model }, { thread: { id: id2, path: rollout2 }, cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });
  await router2.handle({ id: 2, method: 'thread/goal/set', params: { threadId: id2, objective: 'orig', status: 'active' } });
  await sawOutput.promise;
  await assert.rejects(
    router2.handle({ id: 3, method: 'thread/goal/set', params: { threadId: id2, status: 'paused', objective: 'edited' } }),
    /edits could not be saved/,
  );
});

test('refreshGemini shares one concurrent discovery, updates backend in place, and retries after empty discovery', async () => {
  const backend = { stamp: 'v1', facts: { binaryHash: 'old' }, families: [{ model: 'gemini/gemini-4-neon', ids: { low: 'old-low' } }] };
  let calls = 0;
  await refreshGemini(backend, { stamp: () => 'v1', discover: async () => { calls++; return backend; } });
  assert.equal(calls, 0);

  let currentStamp = 'v2';
  const gate = Promise.withResolvers();
  const discovered = { stamp: 'v2', facts: { binaryHash: 'new' }, families: [{ model: 'gemini/gemini-4-neon', ids: { low: 'new-low' } }] };
  const p1 = refreshGemini(backend, { stamp: () => currentStamp, discover: async () => { calls++; return gate.promise; } });
  const p2 = refreshGemini(backend, { stamp: () => currentStamp, discover: async () => { calls++; return discovered; } });
  gate.resolve(discovered);
  await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(backend.stamp, 'v2');
  assert.equal(backend.facts.binaryHash, 'new');
  assert.equal(backend.refreshing, undefined);

  currentStamp = 'v3';
  await assert.rejects(
    refreshGemini(backend, { stamp: () => currentStamp, discover: async () => ({ stamp: 'v3', facts: { binaryHash: 'bad' }, families: [] }) }),
    /no Gemini models/,
  );
  assert.equal(backend.stamp, 'v2');
  assert.equal(backend.facts.binaryHash, 'new');
});

test('goal commands report Gemini history recovery failures as warnings without affecting settings updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-goal-recover-warn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  updateThreadState(dir, id, { terminal: { turnId: 'turn-1', status: 'interrupted' } });
  const warnings = [];
  const router = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal: true } },
    dir,
    ownerId: randomUUID(),
    send: message => { if (message.method === 'warning') warnings.push(message.params); },
    call: async () => ({}),
    recover: async () => { throw Object.assign(new Error('inject rejected'), { code: -32602, data: { detail: 'bad' } }); },
  });
  t.after(async () => { await router.close(); });
  router.opened('thread/start', { model }, { thread: { id, path: join(dir, 'rollout.jsonl') }, cwd: dir, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });

  await assert.rejects(
    router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: id, objective: 'Run goal', status: 'active' } }),
    error => error.message === 'Gemini history recovery failed: inject rejected' && error.code === -32602 && error.data?.detail === 'bad',
  );
  assert.deepEqual(warnings, [{ threadId: id, message: 'Gemini history recovery failed: inject rejected' }]);

  warnings.length = 0;
  await assert.rejects(
    router.handle({ id: 2, method: 'thread/settings/update', params: { threadId: id, model: 'openai/gpt-5' } }),
    error => error.message === 'inject rejected' && error.code === -32602,
  );
  assert.deepEqual(warnings, []);
});
