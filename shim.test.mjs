import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once, on } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { connectCodex, routeCodex } from './adapters/codex/index.mjs';
import { syncKey } from './adapters/codex/project.mjs';
import { pickerPage } from './adapters/codex/timeline.mjs';
import { listenShim } from './session/shim.mjs';
import { sharedGeminiRuntime } from './session/control.mjs';
import { askQuestion } from './session/questions.mjs';
import { geminiRouting } from './session/gemini-router.mjs';
import { buildGoalPauseNote } from './session/gemini-goal.mjs';
import { importableConversation } from './session/gemini-turn.mjs';
import { fromResponses } from './history.mjs';
import { readState, updateThreadState } from './session/sync.mjs';
import { acquireWriter } from './session/writer.mjs';
import { needsGeminiRefresh, refreshGemini, selectModel, startGemini } from './adapters/agy/models.mjs';
import { hasTrustDecision } from './session/folder-trust.mjs';
import { launchPolicy } from './session/launch-policy.mjs';
import { stopProcessGroup } from './session/process-group.mjs';
import { shimLaunch } from './session/router.mjs';

test('launcher preserves backend approval policy and never attaches a noninteractive command', () => {
  const args = ['-a', 'on-request', '-s', 'read-only', '-m', 'openai/test'];
  const launch = shimLaunch([...args, 'resume', '--last'], true, true, 'anthropic/test');
  assert.deepEqual(launch.backend, ['-c', 'model="openai/test"', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="on-request"']);
  assert.deepEqual(launch.client, ['-m', 'openai/test', 'resume', '--last']);
  assert.deepEqual(shimLaunch([], true, true, 'anthropic/test').client, ['-m', 'anthropic/test']);
  assert.deepEqual(shimLaunch(['resume'], true, true, 'anthropic/test').client, ['resume']);
  assert.deepEqual(shimLaunch(['-C', '/x', 'resume'], true, true, 'anthropic/test').client, ['-C', '/x', 'resume']);
  assert.deepEqual(shimLaunch(['resume', 'abc-123'], true, true, 'anthropic/test').client, ['resume', 'abc-123']);
  assert.deepEqual(shimLaunch(['resume', '--all'], true, true, 'anthropic/test').client, ['resume', '--all']);
  for (const args of [['-C', 'sub'], ['--cd=sub'], ['-Csub']]) {
    assert.deepEqual(launchPolicy(args).client, ['-C', join(process.cwd(), 'sub')]);
  }
  assert.deepEqual([[], ['resume'], ['resume', 'abc-123'], ['fork'], ['-C', '/x']].map(args => launchPolicy(args).canAskTrust),
    [true, true, false, false, false]);
  assert.deepEqual(launchPolicy([]).client, []);
  assert.deepEqual(launchPolicy(['resume']).client, ['resume']);
  assert.deepEqual(launchPolicy(['-C', '/x', 'resume']).client, ['-C', '/x', 'resume']);
  assert.deepEqual(launchPolicy(['resume', '--last']).client, ['resume', '--last']);
  assert.deepEqual(launchPolicy(['resume', 'abc-123']).client, ['resume', 'abc-123']);
  assert.deepEqual(launchPolicy(['resume', '--all']).client, ['resume', '--all']);
  assert.deepEqual(launchPolicy(['fork']).client, ['fork']);
  assert.deepEqual(launchPolicy(['--yolo', 'app']), { stock: true });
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
  const router = geminiRouting({ backend: { families: [{ model, ids: { low: 'neon-low' } }] }, dir,
    send: message => {
      events.push(message.method);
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
  await router.opened('thread/start', { model }, { thread: { id, path: join(dir, 'rollout') }, cwd: dir });
  await router.handle({ id: 1, method: 'turn/start', params: { threadId: id, clientUserMessageId: 'client-msg-1', input: [{ type: 'text', text: 'hello' }] } });
  await started.promise;
  assert.deepEqual(userClientIds, [['item/started', 'client-msg-1'], ['item/completed', 'client-msg-1']]);
  const count = events.length;
  await assert.rejects(router.handle({ id: 5, method: 'turn/start',
    params: { threadId: id, model, input: [{ type: 'text', text: 'busy' }] } }), /already active/);
  assert.equal(events.length, count);
  for (const method of ['thread/inject_items', 'thread/shellCommand', 'thread/settings/update', 'thread/fork', 'thread/revert', 'thread/queue/add', 'thread/queue/enqueue']) {
    await assert.rejects(router.handle({ id: 4, method, params: { threadId: id } }), /active Gemini turn.*press Esc/);
  }
  assert.equal(await router.handle({ id: 4, method: 'thread/queue/list', params: { threadId: id } }), false);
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

test('pickerPage preserves native modelProvider on threads with Gemini display segments', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-picker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  updateThreadState(dir, id, {
    segments: [{
      afterCodexTurnId: null,
      display: [{
        model: 'gemini/gemini-4-neon',
        turn: {
          id: 'g-turn-1',
          completedAt: 200,
          items: [{ type: 'userMessage', content: [{ type: 'text', text: 'hello gemini' }] }],
        },
      }],
    }],
  });
  const page = await pickerPage(dir, {
    data: [{ id, model: 'anthropic/claude', modelProvider: 'pi_claude', preview: 'old', updatedAt: 100 }],
  }, async () => ({ data: [] }));
  assert.equal(page.data[0].model, 'gemini/gemini-4-neon');
  assert.equal(page.data[0].modelProvider, 'pi_claude');
  assert.equal(page.data[0].preview, 'hello gemini');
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
  const sent = [];
  const setup = { backend: { families }, dir, send: msg => sent.push(msg), async call() { return {}; } };
  const first = geminiRouting(setup);
  const second = geminiRouting(setup);
  const third = geminiRouting(setup);
  try {
    await first.opened('thread/start', { model, effort: 'max' }, base);
    assert.equal(selectModel(families, model, 'max').effort, 'high');
    await assert.rejects(() => second.opened('thread/resume', { model: base.model }, base), /Cannot own/);
    assert.equal(await second.handle({ id: 1, method: 'thread/settings/update', params: { threadId, model: base.model } }), false);
    assert.equal(readState(dir, threadId).selection.model, model);
    await first.close();
    assert.equal((await second.opened('thread/resume', { model: base.model }, base)).model, base.model);
    assert.equal(readState(dir, threadId).selection, null);
    await second.close();
    updateThreadState(dir, threadId, { selection: { model: 'gemini/removed' } });
    const resumed = await third.opened('thread/resume', {}, base);
    assert.equal(resumed.model, 'gemini/removed');
    assert.equal(resumed.collaborationMode.settings.model, resumed.model);
    assert.equal(readState(dir, threadId).selection.model, 'gemini/removed');
    sent.length = 0;
    assert.equal(await third.handle({ id: 2, method: 'turn/start',
      params: { threadId, input: [{ type: 'text', text: 'continue' }] } }), true);
    assert.ok(sent.find(m => m.id === 2)?.result?.turn?.id);
    const failedTurn = sent.find(m => m.method === 'turn/completed')?.params?.turn;
    assert.equal(failedTurn?.status, 'failed');
    assert.match(failedTurn?.error?.message ?? '', /unavailable/);
  } finally { await first.close(); await second.close(); await third.close(); }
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
  await assert.rejects(() => router.opened('thread/resume', { model: 'gemini/missing' }, base), /unavailable/);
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
  await router.opened('thread/resume', {}, base);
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

  const makeRouter = async (supportsGoal, sandbox = { type: 'dangerFullAccess' }, approvalPolicy = 'on-request') => {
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
    await router.opened('thread/start', { model }, {
      thread: { id },
      cwd: dir,
      sandbox,
      approvalPolicy,
    });
    return router;
  };

  // Pre-flight 1: unsupported agy rejects before Codex write.
  const noGoal = await makeRouter(false);
  t.after(async () => { await noGoal.close(); });
  await assert.rejects(
    noGoal.handle({ id: 1, method: 'thread/goal/set', params: { threadId: id, objective: 'Do work' } }),
    /does not advertise \/goal/,
  );
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  await noGoal.close();

  // Pre-flight 2: approvalPolicy 'never' without dangerFullAccess rejects before Codex write.
  const badPolicy = await makeRouter(true, { type: 'workspaceWrite' }, 'never');
  t.after(async () => { await badPolicy.close(); });
  await assert.rejects(
    badPolicy.handle({ id: 2, method: 'thread/goal/set', params: { threadId: id, objective: 'Do work' } }),
    /--yolo or on-request/,
  );
  assert.equal(calls.some(c => c.method === 'thread/goal/set'), false);
  await badPolicy.close();

  const router = await makeRouter(true);
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });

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
  assert.equal(router.isBusy(id), false);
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

  await router.opened('thread/start', {}, { thread: { id }, model: 'anthropic/claude', cwd: dir });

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
        send({ method: 'thread/settings/updated', params: { threadId: tid, threadSettings: { model: 'anthropic/claude' } } });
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
  await until(() => received.some(m => m.method === 'thread/goal/updated' && m.params.threadId === id1));
  const reply1Idx = received.findIndex(m => m.id === 1);
  const goalUpdate1Idx = received.findIndex(m => m.method === 'thread/goal/updated' && m.params.threadId === id1);
  assert.ok(reply1Idx >= 0 && goalUpdate1Idx > reply1Idx);
  assert.equal(received[goalUpdate1Idx].params.goal.status, 'complete');
  assert.equal(received[goalUpdate1Idx].params.goal.tokensUsed, 350);
  const settingsUpdate1Idx = received.findIndex(m => m.method === 'thread/settings/updated' && m.params.threadId === id1);
  assert.ok(settingsUpdate1Idx > reply1Idx);
  assert.equal(received[settingsUpdate1Idx].params.threadSettings.model, model);

  // Resume thread 2 with active Codex goal (even with explicitModel / saved Gemini selection):
  // keeps native model and emits a warning.
  const res2 = await rpc(2, 'thread/resume', { threadId: id2, excludeTurns: true });
  assert.equal(res2.result.model, 'anthropic/claude');
  await until(() => received.some(m => m.method === 'warning' && m.params.threadId === id2 && /active Codex goal/.test(m.params.message)));

  // Fork with deferGoalContinuation: true opened on Gemini pauses the copied active goal with origin: 'automatic'
  // and holds thread/goal/updated until AFTER the thread/fork reply is delivered.
  const res3 = await rpc(3, 'thread/fork', { threadId: id2, model, deferGoalContinuation: true });
  assert.equal(res3.result.model, model);
  await until(() => received.some(m => m.method === 'thread/goal/updated' && m.params.threadId === forkId));
  const reply3Idx = received.findIndex(m => m.id === 3);
  const forkGoalUpdateIdx = received.findIndex(m => m.method === 'thread/goal/updated' && m.params.threadId === forkId);
  assert.ok(reply3Idx >= 0 && forkGoalUpdateIdx > reply3Idx);
  assert.equal(received[forkGoalUpdateIdx].params.goal.status, 'paused');
  const forkGoal = await rpc(4, 'thread/goal/get', { threadId: forkId });
  assert.equal(forkGoal.result.goal.status, 'paused');

  // Updates that arrive after a thread is open are not held.
  await rpc(5, 'thread/goal/set', { threadId: id2, status: 'paused' });
  assert.ok(received.some(m => m.method === 'thread/goal/updated' && m.params.threadId === id2 && m.params.goal.status === 'paused'));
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
  await router.opened('thread/start', { model }, { thread: { id, path: rolloutPath }, cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });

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
  await router2.opened('thread/start', { model }, { thread: { id: id2, path: rollout2 }, cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });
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

test('a service that starts before agy can sign in lists the saved models and recovers on the first turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-start-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const cacheFile = join(dir, 'gemini-models.json');
  const stamp = () => 'v1';
  const model = 'gemini/gemini-4-neon';
  const found = { stamp: 'v1', facts: { binaryHash: 'verified' }, images: true, families: [{ model, ids: { low: 'neon-low' } }] };
  const locked = async () => { throw new Error('Authentication required'); };
  await startGemini(cacheFile, { stamp, discover: async () => found });

  const backend = await startGemini(cacheFile, { stamp, discover: locked });
  assert.equal(selectModel(backend.families, model, 'low').acpModel, 'neon-low');
  assert.equal(backend.images, true);
  assert.equal(needsGeminiRefresh(backend, { stamp }), true);
  await assert.rejects(refreshGemini(backend, { stamp, discover: locked }), /Authentication required/);
  await refreshGemini(backend, { stamp, discover: async () => found });
  assert.equal(backend.facts.binaryHash, 'verified');
  assert.equal(needsGeminiRefresh(backend, { stamp }), false);
});

test('Gemini startup keeps a good list, ignores a damaged one and saves a later recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const stamp = () => 'v1';
  const found = { stamp: 'v1', facts: {}, images: true, families: [{ model: 'gemini/gemini-4-neon', ids: { low: 'neon-low' } }] };
  const locked = async () => { throw new Error('Authentication required'); };
  assert.deepEqual((await startGemini(dir, { stamp, discover: async () => found })).families, found.families);
  const cacheFile = join(dir, 'gemini-models.json');
  for (const damaged of ['{}', 'null', '{"families":[{}]}', '{']) {
    await writeFile(cacheFile, damaged);
    assert.deepEqual((await startGemini(cacheFile, { stamp, discover: locked })).families, []);
  }
  const backend = await startGemini(cacheFile, { stamp, discover: locked });
  await refreshGemini(backend, { stamp, discover: async () => found });
  assert.deepEqual((await startGemini(cacheFile, { stamp, discover: locked })).families, found.families);
});

test('selecting a Gemini model missing at startup checks agy again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-select-'));
  const model = 'gemini/gemini-4-neon', threadId = randomUUID();
  const backend = { families: [], stamp: 'unverified' };
  backend.refreshing = Promise.resolve().then(() => {
    Object.assign(backend, { families: [{ model, ids: { low: 'neon-low' } }] });
    delete backend.refreshing;
  });
  const router = geminiRouting({ dir, backend, send() {}, async call() { return {}; } });
  t.after(async () => { await router.close(); await rm(dir, { recursive: true, force: true }); });
  const result = await router.opened('thread/start', { model }, { thread: { id: threadId }, model: 'openai/test' });
  assert.equal(result.model, model);
});

test('a folder has a trust decision only through its own entry, its repository or a registered worktree', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'folder-trust-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), worktree = join(dir, 'worktree'), fake = join(dir, 'fake');
  const gitDir = join(repo, '.git', 'worktrees', 'worktree');
  for (const folder of [join(repo, 'src'), gitDir, worktree, fake]) await mkdir(folder, { recursive: true });
  await writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(gitDir, 'gitdir'), join(worktree, '.git') + '\n');
  await writeFile(join(gitDir, 'commondir'), '../..\n');
  for (const folder of [worktree, fake]) await writeFile(join(folder, '.git'), 'gitdir: ' + gitDir + '\n');
  const projects = { [repo]: { trust_level: 'trusted' } };
  assert.equal(hasTrustDecision(projects, join(repo, 'src')), true);
  assert.equal(hasTrustDecision(projects, worktree), true);
  assert.equal(hasTrustDecision(projects, fake), false);
  assert.equal(hasTrustDecision(projects, dir), false);
  assert.equal(hasTrustDecision(undefined, repo), false);
});

test('the bridge fills only a missing launch folder and lists indexed threads after the disk scan', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-list-'));
  const forwarded = [];
  let indexFails = false;
  const h = createRouteHarness({ env: { CODEX_PI_STATE_KEY_FILE: join(dir, 'reasoning.key') }, launch: { cwd: '/launch' },
    onWrite(message, reply) {
      forwarded.push([message.method, message.params]);
      if (message.method !== 'thread/list') return reply({ id: message.id, result: {} });
      if (message.params.useStateDbOnly && indexFails) return reply({ id: message.id, error: { code: -32603, message: 'no index' } });
      reply({ id: message.id, result: { data: [{ id: message.params.useStateDbOnly ? 'indexed' : 'scanned' }] } });
    } });
  t.after(async () => { await h.close(); await rm(dir, { recursive: true, force: true }); });
  await h.rpc(1, 'config/read', { cwd: null });
  await h.rpc(2, 'config/read', { cwd: '.' });
  assert.deepEqual(forwarded.map(([, params]) => params.cwd), [null, '/launch']);
  forwarded.length = 0;
  assert.equal((await h.rpc(3, 'thread/list', { limit: 1 })).result.data[0].id, 'indexed');
  assert.deepEqual(forwarded.map(([, params]) => params.useStateDbOnly), [undefined, true]);
  indexFails = true;
  assert.equal((await h.rpc(4, 'thread/list', { limit: 1 })).result.data[0].id, 'scanned');
});

function createRouteHarness({ env, gemini, explicitModel, shared, launch, onWrite }) {
  const socket = new EventEmitter();
  const sent = [];
  socket.readyState = WebSocket.OPEN;
  socket.OPEN = WebSocket.OPEN;
  socket.send = (raw, done) => { sent.push(JSON.parse(raw)); done?.(); };
  socket.close = () => { socket.readyState = WebSocket.CLOSED; socket.emit('close'); };
  socket.terminate = () => socket.close();
  const lineQueue = [];
  let pull = null;
  let closed = false;
  const lines = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (lineQueue.length) return Promise.resolve({ value: lineQueue.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise(resolve => { pull = resolve; });
        },
      };
    },
    close() { closed = true; pull?.({ value: undefined, done: true }); pull = null; },
  };
  const pushBackend = msg => {
    const line = JSON.stringify(msg);
    if (pull) { const resolve = pull; pull = null; resolve({ value: line, done: false }); }
    else lineQueue.push(line);
  };
  const done = routeCodex(socket, { env, gemini, explicitModel, shared, launch }, {
    lines,
    exited: Promise.resolve(),
    available: () => !closed,
    write: line => { onWrite?.(JSON.parse(line), pushBackend); return true; },
    close: () => lines.close(),
  });
  const rpc = async (id, method, params) => {
    const before = sent.length;
    socket.emit('message', Buffer.from(JSON.stringify({ id, method, params })), false);
    for (;;) {
      const reply = sent.slice(before).find(m => m.id === id);
      if (reply) return reply;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { socket, sent, rpc, close: async () => { socket.close(); await done; } };
}

test('routeCodex warns with monotonic sequence numbers on goal and settings rejections, skips helper threads, logs JSONL without params, and writes fatal rejections to CODEX_PI_WARNINGS_FILE', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-error-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threadsDir = join(root, 'threads');
  await mkdir(threadsDir);
  const warningsFile = join(root, 'warnings.log');
  const id = randomUUID();
  const helperId = randomUUID();
  const rollout = join(root, 'rollout.jsonl');
  const rolloutBytes = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  await writeFile(rollout, rolloutBytes);
  const model = 'gemini/gemini-4-neon';
  const secretObjective = 'TOP_SECRET_PROMPT_DO_NOT_LOG';
  const blockCompactGoal = Promise.withResolvers();
  blockCompactGoal.promise.catch(() => {});
  const inGoalTurn = Promise.withResolvers();

  const h = createRouteHarness({
    env: { CODEX_PI_STATE_KEY_FILE: join(root, 'reasoning.key'), CODEX_PI_WARNINGS_FILE: warningsFile },
    gemini: { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal: true } },
    onWrite(msg, reply) {
      if (msg.method === 'thread/start') {
        const isHelper = Boolean(msg.params?.ephemeral);
        reply({ id: msg.id, result: {
          model: 'anthropic/claude', cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request',
          thread: { id: isHelper ? helperId : id, path: rollout, ...(isHelper && { ephemeral: true, threadSource: 'thread_title' }) },
        } });
      } else if (msg.method === 'thread/inject_items') {
        reply({ id: msg.id, error: { code: -32602, message: 'inject rejected', data: { detail: 'bad' } } });
      } else if (msg.method === 'thread/settings/update' && msg.params?.threadId === helperId) {
        reply({ id: msg.id, error: { code: -32000, message: 'helper backend error' } });
      } else if (msg.method === 'thread/goal/get') {
        reply({ id: msg.id, result: { goal: null } });
      } else if (msg.method === 'thread/turns/list') {
        reply({ id: msg.id, result: { data: [] } });
      } else if (msg.method === 'thread/goal/set') {
        reply({ id: msg.id, result: { goal: { objective: msg.params.objective, status: 'paused', tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1700000000, updatedAt: 1700000000 } } });
      } else if (msg.method === 'skills/list') {
        inGoalTurn.resolve();
        blockCompactGoal.promise.then(() => reply({ id: msg.id, result: { data: [] } }), () => reply({ id: msg.id, error: { code: -32000, message: 'aborted' } }));
      } else {
        reply({ id: msg.id, result: {} });
      }
    },
  });
  t.after(async () => { blockCompactGoal.reject(new Error('done')); await h.close(); });

  await h.rpc(1, 'thread/start', { model });
  await h.rpc(2, 'thread/start', { ephemeral: true, threadSource: 'thread_title' });

  // Seed pendingSync so recovery calls thread/inject_items and fails with -32602 + data.
  const pendingItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] };
  const seedPendingSync = () => updateThreadState(threadsDir, id, {
    segments: [{
      agyConversationId: randomUUID(), afterCodexTurnId: null, cwd: root, importedStepCount: 0, syncedStepCount: 0,
      pendingSync: {
        batch: 'b1', fromStep: 0, toStep: 1, final: true, offset: rolloutBytes.length,
        prefixHash: createHash('sha256').update(rolloutBytes).digest('hex'),
        items: [pendingItem], keys: [syncKey(pendingItem)], writerGroup: 99999999,
      },
    }],
  });

  seedPendingSync();
  const r1 = await h.rpc(3, 'thread/goal/set', { threadId: id, objective: secretObjective, status: 'active' });
  assert.equal(r1.error.code, -32602);
  assert.equal(r1.error.message, 'inject rejected');
  assert.deepEqual(r1.error.data, { detail: 'bad' });

  seedPendingSync();
  const r2 = await h.rpc(4, 'thread/goal/set', { threadId: id, objective: secretObjective, status: 'active' });
  assert.equal(r2.error.message, 'inject rejected');

  seedPendingSync();
  const r3 = await h.rpc(5, 'thread/settings/update', { threadId: id, model: 'openai/gpt-5' });
  assert.equal(r3.error.code, -32602);
  assert.equal(r3.error.message, 'inject rejected');

  // Helper thread rejection must NOT emit a TUI warning.
  const rHelper = await h.rpc(6, 'thread/settings/update', { threadId: helperId, model });
  assert.equal(rHelper.error.message, 'helper backend error');

  const warnings = h.sent.filter(m => m.method === 'warning').map(m => m.params);
  assert.deepEqual(warnings, [
    { threadId: id, message: '[1] thread/goal/set: inject rejected' },
    { threadId: id, message: '[2] thread/goal/set: inject rejected' },
    { threadId: id, message: '[3] thread/settings/update: inject rejected' },
  ]);

  // Clear pendingSync and verify fatalOnError writes review/start and thread/compact/start to CODEX_PI_WARNINGS_FILE.
  updateThreadState(threadsDir, id, { segments: [] });
  const rReview = await h.rpc(7, 'review/start', { threadId: id });
  assert.match(rReview.error.message, /Select a Codex or Claude model/);
  assert.equal(h.sent.filter(m => m.method === 'warning').length, 3);

  await h.rpc(8, 'thread/goal/set', { threadId: id, objective: 'Run goal', status: 'active' });
  await inGoalTurn.promise;
  const rCompact = await h.rpc(9, 'thread/compact/start', { threadId: id });
  assert.match(rCompact.error.message, /active Gemini turn.*press Esc/);
  assert.equal(h.sent.filter(m => m.method === 'warning').length, 3);

  const fatalText = await readFile(warningsFile, 'utf8');
  assert.match(fatalText, /^review\/start: Select a Codex or Claude model for this command$/m);
  assert.match(fatalText, /^thread\/compact\/start: Finish or interrupt the active Gemini turn first \(press Esc\)$/m);

  const logPath = join(root, 'bridge.log');
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);
  const logRaw = await readFile(logPath, 'utf8');
  assert.doesNotMatch(logRaw, new RegExp(secretObjective));
  const entries = logRaw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries[0].method, 'thread/goal/set');
  assert.equal(entries[0].threadId, id);
  assert.equal(entries[0].code, -32602);
  assert.equal(entries[0].message, 'inject rejected');
  assert.ok(entries.some(e => e.method === 'review/start'));
  assert.ok(entries.some(e => e.method === 'thread/compact/start'));
});

test('routeCodex rotates bridge.log above 1 MB and stays non-throwing when bridge.log is unwritable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-log-rotate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'threads'));
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const logPath = join(root, 'bridge.log');
  await writeFile(logPath, 'x'.repeat(1_000_005));

  const h1 = createRouteHarness({
    env: { CODEX_PI_STATE_KEY_FILE: join(root, 'reasoning.key') },
    gemini: { families: [{ model, ids: { low: 'neon-low' } }] },
    onWrite(msg, reply) {
      if (msg.method === 'thread/start') reply({ id: msg.id, result: { model: 'anthropic/claude', cwd: root, thread: { id } } });
      else reply({ id: msg.id, result: {} });
    },
  });
  t.after(() => h1.close());
  await h1.rpc(1, 'thread/start', { model });
  const err1 = await h1.rpc(2, 'review/start', { threadId: id });
  assert.match(err1.error.message, /Select a Codex or Claude model/);
  assert.equal((await stat(logPath + '.old')).size, 1_000_005);
  const rotatedLines = (await readFile(logPath, 'utf8')).trim().split('\n');
  assert.equal(rotatedLines.length, 1);
  assert.equal(JSON.parse(rotatedLines[0]).method, 'review/start');

  // Unwritable bridge.log (replaced with a directory) must not throw or drop JSON-RPC error replies.
  await rm(logPath);
  await mkdir(logPath);
  const err2 = await h1.rpc(3, 'review/start', { threadId: id });
  assert.match(err2.error.message, /Select a Codex or Claude model/);
});

test('shared-service policy rejection on turn/start returns a clean failed turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-shared-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const events = [];
  const shared = {
    threads: new Map(), running: new Map(), questions: new Map(), activatingGoals: new Set(),
    writers: new Map(), requests: new Map(),
    subscribe() {}, detach() {}, publish: msg => events.push(msg),
  };
  const router = geminiRouting({
    shared, dir,
    backend: { families: [{ model, ids: { low: 'neon-low' } }] },
    send: msg => events.push(msg),
    call: async () => ({}),
  });
  t.after(() => router.close());
  await router.opened('thread/start', { model }, {
    thread: { id, path: join(root, 'rollout.jsonl') }, model: 'anthropic/claude', cwd: root,
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request',
  });
  assert.equal(await router.handle({
    id: 1, method: 'turn/start',
    params: { threadId: id, approvalsReviewer: 'auto_review', approvalPolicy: 'on-request', input: [{ type: 'text', text: 'hi' }] },
  }), true);
  const reply = events.find(e => e.id === 1);
  assert.ok(reply?.result?.turn?.id);
  const completed = events.find(e => e.method === 'turn/completed' && e.params.turn.id === reply.result.turn.id);
  assert.equal(completed?.params.turn.status, 'failed');
  assert.match(completed?.params.turn.error?.message ?? '', /cannot use automatic approval review/);
});

test('routeCodex cleans up idle thread/unsubscribe, releases direct locks after failed unattached fork and resume, and preserves resumeModel across helper resumes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-locks-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threadsDir = join(root, 'threads');
  await mkdir(threadsDir);
  const id1 = randomUUID();
  const id2 = randomUUID();
  const id3 = randomUUID();
  const helperId = randomUUID();
  const userId = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const cutTurnId = 'gemini-cut-turn';

  updateThreadState(threadsDir, id2, {
    selection: { model, effort: 'low' },
    segments: [{
      agyConversationId: randomUUID(), afterCodexTurnId: null, cwd: root, importedStepCount: 0, syncedStepCount: 1,
      display: [{ turnId: cutTurnId, turn: { id: cutTurnId, status: 'completed', items: [] } }],
    }],
  });
  updateThreadState(threadsDir, id3, {
    goalRun: { turnId: 'stale-turn', startedAt: 1000, liveTokens: 0, codexCreatedAt: 0, pendingStatus: 'paused' },
    segments: [{
      agyConversationId: randomUUID(), afterCodexTurnId: null, cwd: root, importedStepCount: 0, syncedStepCount: 1,
      display: [{ turnId: 'g-turn-3', turn: { id: 'g-turn-3', status: 'completed', items: [] } }],
    }],
  });

  const h = createRouteHarness({
    explicitModel: model,
    env: { CODEX_PI_STATE_KEY_FILE: join(root, 'reasoning.key') },
    gemini: { families: [{ model, ids: { low: 'neon-low' } }] },
    onWrite(msg, reply) {
      if (msg.method === 'thread/start') {
        reply({ id: msg.id, result: { model: 'anthropic/claude', cwd: root, thread: { id: id1, path: join(root, 'r1.jsonl') } } });
      } else if (msg.method === 'thread/resume') {
        if (msg.params.threadId === id3) {
          reply({ id: msg.id, result: { model: 'anthropic/claude', cwd: root, thread: { id: id3, path: join(root, 'r3.jsonl') } } });
        } else if (msg.params.threadId === helperId) {
          reply({ id: msg.id, result: { model: 'anthropic/claude', cwd: root, thread: { id: helperId, ephemeral: true, threadSource: 'subagent' } } });
        } else {
          reply({ id: msg.id, result: { model: 'anthropic/claude', cwd: root, thread: { id: userId, path: join(root, 'ru.jsonl') } } });
        }
      } else if (msg.method === 'thread/turns/list' && msg.params.threadId === id3) {
        reply({ id: msg.id, error: { code: -32000, message: 'timeline read failed' } });
      } else if (msg.method === 'thread/goal/get') {
        reply({ id: msg.id, result: { goal: null } });
      } else if (msg.method === 'thread/turns/list' || msg.method === 'thread/items/list') {
        reply({ id: msg.id, result: { data: [] } });
      } else {
        reply({ id: msg.id, result: {} });
      }
    },
  });
  t.after(() => h.close());

  // 1. Idle thread/unsubscribe releases the direct-mode writer lock.
  await h.rpc(1, 'thread/start', { model });
  assert.throws(() => acquireWriter(threadsDir, id1), /Cannot own/);
  await h.rpc(2, 'thread/unsubscribe', { threadId: id1 });
  acquireWriter(threadsDir, id1)();

  // 2. Failed unattached thread/fork releases the direct-mode writer lock via releaseIfDetached.
  const forkErr = await h.rpc(3, 'thread/fork', { threadId: id2, beforeTurnId: cutTurnId });
  assert.equal(forkErr.error.code, -32602);
  acquireWriter(threadsDir, id2)();

  // 3. Failed thread/resume (after reconcileGoalRun acquired own) releases the lock via releaseIfDetached.
  const resumeErr = await h.rpc(4, 'thread/resume', { threadId: id3 });
  assert.match(resumeErr.error.message, /timeline read failed/);
  acquireWriter(threadsDir, id3)();

  // 4. Resuming a non-user helper thread must not consume explicitModel (resumeModel).
  const helperRes = await h.rpc(5, 'thread/resume', { threadId: helperId, excludeTurns: true });
  assert.equal(helperRes.result.model, 'anthropic/claude');
  const userRes = await h.rpc(6, 'thread/resume', { threadId: userId, excludeTurns: true });
  assert.equal(userRes.result.model, model);
});

test('turn/steer validates inputs with -32600, rejects missing localImage ENOENT and turn-ended races, and reuses cached skills', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-steer-validate-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const imgPath = join(root, 'ok.png');
  await writeFile(imgPath, png);
  const skillDir = join(root, 'my-skill');
  await mkdir(skillDir);
  const skillPath = join(skillDir, 'SKILL.md');
  await writeFile(skillPath, '---\nname: my:skill\ndescription: test\n---\nbody\n');
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const naming = Promise.withResolvers();
  const skillsLoaded = Promise.withResolvers();
  let skillsCalls = 0;
  let turnId;
  const backend = { families: [{ model, ids: { low: 'neon-low' } }], images: false };
  const router = geminiRouting({
    backend,
    dir,
    send: message => { if (message.method === 'turn/started') turnId = message.params.turn.id; },
    call: async method => {
      if (method === 'skills/list') {
        skillsCalls++;
        return { data: [{ cwd: root, skills: [{ name: 'my:skill', path: skillPath, enabled: true, scope: 'user' }] }] };
      }
      if (method === 'thread/name/set') {
        skillsLoaded.resolve();
        return naming.promise;
      }
      return {};
    },
  });
  t.after(async () => { naming.reject(new Error('done')); await router.close(); await rm(root, { recursive: true, force: true }); });
  await router.opened('thread/start', { model }, { thread: { id, path: join(dir, 'rollout') }, cwd: root });
  await router.handle({ id: 1, method: 'turn/start', params: { threadId: id, input: [{ type: 'text', text: 'start' }] } });
  await skillsLoaded.promise;
  assert.equal(skillsCalls, 1);

  await assert.rejects(
    router.handle({ id: 2, method: 'turn/steer', params: { threadId: id, input: [{ type: 'text', text: 'hi' }] } }),
    error => error.code === -32600 && /expectedTurnId/.test(error.message),
  );
  await assert.rejects(
    router.handle({ id: 21, method: 'turn/steer', params: { threadId: id, expectedTurnId: 'ended', input: [{ type: 'text', text: 'nope' }] } }),
    error => error.code === -32600 && error.data === undefined && /expected active turn id/.test(error.message),
  );
  await assert.rejects(
    router.handle({ id: 3, method: 'turn/steer', params: { threadId: id, expectedTurnId: turnId, input: [{ type: 'localImage', path: 'missing.png' }] } }),
    error => error.code === -32600 && /ENOENT/.test(error.message),
  );
  await assert.rejects(
    router.handle({ id: 4, method: 'turn/steer', params: { threadId: id, expectedTurnId: turnId, input: [{ type: 'localImage', path: 'ok.png' }] } }),
    error => error.code === -32600 && /does not accept images/.test(error.message),
  );
  // Cached active.steer.skillNames maps $my:skill without re-querying skills/list.
  assert.equal(await router.handle({ id: 5, method: 'turn/steer',
    params: { threadId: id, expectedTurnId: turnId, input: [{ type: 'skill', name: 'my:skill', path: skillPath }] } }), true);
  assert.equal(skillsCalls, 1);

  // Turn aborted while async localImage validation is awaiting disk read fails with -32600.
  backend.images = true;
  const racingSteer = router.handle({ id: 6, method: 'turn/steer',
    params: { threadId: id, expectedTurnId: turnId, input: [{ type: 'localImage', path: imgPath }] } });
  await router.handle({ id: 7, method: 'turn/interrupt', params: { threadId: id, turnId } });
  await assert.rejects(racingSteer, error => error.code === -32600 && /ended/.test(error.message));
});

async function createSteerHarness(t, { prefix = 'bridge-steer-', approvalPolicy = 'never', supportsGoal = false, capabilities = { loadSession: true }, goal = null, script, onSend, onCall, recover }) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const rolloutPath = join(root, 'rollout.jsonl');
  await writeFile(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  const logFile = join(root, 'agy.jsonl');
  const fakeAgy = join(root, 'fake-agy');
  const { onPrompt = '', onLine = '', cancelTokens = 10, onCancel } = typeof script === 'function' ? script(root) : script;
  const cancelBody = onCancel ?? `send({ id: replyId, result: { stopReason: 'cancelled', usage: { totalTokens: ${cancelTokens} } } });`;
  const agyScript = `#!/usr/bin/env node
    const fs = require('node:fs');
    const log = entry => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
    const waitFile = file => new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync(file)) { clearInterval(timer); resolve(); } }, 5); });
    const send = msg => console.log(JSON.stringify(msg));
    const emitUpdate = update => send({ method: 'session/update', params: { sessionId, update } });
    // The bridge answers a request for another session without touching the turn. Its reply proves that it read everything sent before.
    const sendBarrier = id => send({ id, method: 'session/request_permission', params: { sessionId: 'other', toolCall: { toolCallId: id }, options: [] } });
    const sessionId = '${randomUUID()}', state = {};
    let promptNum = 0, activePromptId = null;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      log(msg);
      const { id, method, params } = msg;
      if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: ${JSON.stringify(capabilities)} } });
      else if (method === 'session/new') send({ id, result: { sessionId } });
      else if (method === 'session/set_model') send({ id, result: {} });
      else if (method === 'session/prompt') { promptNum++; activePromptId = id; const myId = id; ${onPrompt} }
      ${onLine}
      else if (method === 'session/cancel' && activePromptId !== null) { const replyId = activePromptId; activePromptId = null; ${cancelBody} }
    });
  `;
  await writeFile(fakeAgy, agyScript, { mode: 0o700 });
  const binaryHash = createHash('sha256').update(agyScript).digest('hex');
  const model = 'gemini/gemini-4-neon';
  const events = [];
  const completed = Promise.withResolvers();
  let turnId;
  let codexGoal = goal ? { ...goal } : null;
  const router = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: { binary: fakeAgy, binaryHash, ...(supportsGoal && { supportsGoal: true }) } },
    dir, ownerId: randomUUID(),
    send: message => {
      events.push(message);
      if (message.method === 'turn/started') turnId = message.params.turn.id;
      if (message.method === 'turn/completed') completed.resolve(message.params.turn);
      onSend?.(message);
    },
    call: async (method, params) => {
      const handled = await onCall?.(method, params);
      if (handled !== undefined) return handled;
      if (supportsGoal && method === 'thread/goal/get') return { goal: codexGoal };
      if (supportsGoal && method === 'thread/goal/set') {
        codexGoal = codexGoal
          ? {
              ...codexGoal,
              ...(params.objective != null && { objective: params.objective }),
              ...(params.tokenBudget !== undefined && { tokenBudget: params.tokenBudget }),
              status: params.status ?? codexGoal.status,
            }
          : {
              objective: params.objective,
              tokenBudget: params.tokenBudget ?? null,
              status: params.status ?? 'paused',
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1700001000,
              updatedAt: 1700001000,
            };
        return { goal: codexGoal };
      }
      return method === 'skills/list' || method === 'thread/turns/list' ? { data: [] } : {};
    },
    recover,
  });
  t.after(async () => { await router.close(); await rm(root, { recursive: true, force: true }); });
  await router.opened('thread/start', { model }, { thread: { id, path: rolloutPath }, cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy });
  const readLog = async () => (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const beforeTurnEnds = check => until(async () => {
    if (await check()) return true;
    const ended = events.find(e => e.method === 'turn/completed');
    if (ended) throw new Error(`The turn ended early: ${JSON.stringify(ended.params.turn.error ?? ended.params.turn.status)}`);
    return false;
  });
  const logged = check => beforeTurnEnds(async () => {
    try { return check(await readLog()); } catch { return false; }
  });
  const promptReceived = count => logged(log => log.filter(m => m.method === 'session/prompt').length >= count);
  const barrierPassed = barrierId => logged(log => log.some(m => !m.method && m.id === barrierId));
  const sawDelta = delta => beforeTurnEnds(() => events.some(e => e.method === 'item/agentMessage/delta' && e.params.delta === delta));
  const idleWarnings = () => events.filter(e => e.method === 'warning' && /no output for|still idle/.test(e.params.message)).map(e => e.params.message);
  return { root, dir, id, router, events, completed: completed.promise, readLog, promptReceived, barrierPassed, sawDelta, idleWarnings,
    get turnId() { return turnId; }, get goal() { return codexGoal; } };
}

test('turn/steer waits for parallel tools, coalesces steers, echoes clientIds, and cancels mid-stream closing agentMessage', async t => {
  const bothToolsStarted = Promise.withResolvers();
  const c1Done = Promise.withResolvers();
  const prompt2Chunk = Promise.withResolvers();
  let startedTools = 0;
  let gate1, gate2;
  const h = await createSteerHarness(t, {
    prefix: 'bridge-steer-tools-',
    script: root => {
      gate1 = join(root, 'gate-c1');
      gate2 = join(root, 'gate-c2');
      return {
        cancelTokens: 40,
        onPrompt: `
          if (promptNum === 1) {
            emitUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'step1' } });
            emitUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'step2' } });
            waitFile(${JSON.stringify(gate1)}).then(() => {
              emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: { output: 'ok1', exit_code: 0 } });
              return waitFile(${JSON.stringify(gate2)});
            }).then(() => {
              emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed', rawOutput: { output: 'ok2', exit_code: 0 } });
            });
          } else if (promptNum === 2) {
            emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streaming partial' } });
          } else if (promptNum === 3) {
            emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final steered reply' } });
            activePromptId = null;
            send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 60 } } });
          }
        `,
      };
    },
    onSend: message => {
      if (message.method === 'item/started' && message.params.item.type === 'commandExecution' && ++startedTools === 2) bothToolsStarted.resolve();
      if (message.method === 'item/completed' && message.params.item.id === 'c1') c1Done.resolve();
      if (message.method === 'item/agentMessage/delta' && message.params.delta === 'streaming partial') prompt2Chunk.resolve();
    },
  });

  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, clientUserMessageId: 'u0', input: [{ type: 'text', text: 'initial' }] } });
  await bothToolsStarted.promise;

  // Two steers while parallel tools c1 & c2 are in flight reply immediately and do NOT cancel or emit userMessage yet.
  await h.router.handle({ id: 2, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, clientUserMessageId: 's1', input: [{ type: 'text', text: 'steer one' }] } });
  await h.router.handle({ id: 3, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, clientUserMessageId: 's2', input: [{ type: 'text', text: 'steer two' }] } });
  assert.deepEqual(h.events.find(e => e.id === 2), { id: 2, result: { turnId: h.turnId } });
  assert.deepEqual(h.events.find(e => e.id === 3), { id: 3, result: { turnId: h.turnId } });

  // Complete c1 only -> still waiting for c2, zero session/cancel sent.
  await writeFile(gate1, '');
  await c1Done.promise;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await h.readLog()).some(entry => entry.method === 'session/cancel'), false);
  assert.equal(h.events.filter(e => e.method === 'item/started' && e.params.item.type === 'userMessage').length, 1);

  // Complete c2 -> cancels Prompt 1, emits s1 & s2 userMessages, and runs coalesced Prompt 2.
  await writeFile(gate2, '');
  await prompt2Chunk.promise;

  // Third steer mid-stream (no tools in flight) cancels Prompt 2 immediately, closes open agentMessage, and runs Prompt 3.
  await h.router.handle({ id: 4, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, clientUserMessageId: 's3', input: [{ type: 'text', text: 'steer three' }] } });
  await h.completed;

  const prompts = (await h.readLog()).filter(entry => entry.method === 'session/prompt');
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts.map(p => p.params.sessionId)).size, 1);
  assert.deepEqual(prompts[1].params.prompt, [{ type: 'text', text: 'steer one' }, { type: 'text', text: 'steer two' }]);
  assert.deepEqual(prompts[2].params.prompt, [{ type: 'text', text: 'steer three' }]);

  const seq = h.events
    .filter(e => e.method === 'item/started' || e.method === 'item/completed')
    .map(e => [e.method, e.params.item.type, e.params.item.clientId ?? e.params.item.id]);
  const c2Idx = seq.findIndex(([m, type, key]) => m === 'item/completed' && type === 'commandExecution' && key === 'c2');
  const s1Idx = seq.findIndex(([m, type, key]) => m === 'item/started' && type === 'userMessage' && key === 's1');
  const s2Idx = seq.findIndex(([m, type, key]) => m === 'item/started' && type === 'userMessage' && key === 's2');
  const partialCloseIdx = seq.findIndex(([m, type]) => m === 'item/completed' && type === 'agentMessage');
  const s3Idx = seq.findIndex(([m, type, key]) => m === 'item/started' && type === 'userMessage' && key === 's3');
  assert.ok(c2Idx > 0 && s1Idx > c2Idx && s2Idx > s1Idx);
  assert.ok(partialCloseIdx > s2Idx && s3Idx > partialCloseIdx);
});

test('turn/steer guards startup window and enforces permission reply ordering for Allow once and Deny once', async t => {
  const waitExists = async file => {
    for (;;) {
      try { await readFile(file); return; } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
    }
  };
  const skillsGate = Promise.withResolvers();
  const inSkills = Promise.withResolvers();
  const permAllowReq = Promise.withResolvers();
  const permDenyReq = Promise.withResolvers();
  const userInputItemIds = [];
  let prompt1Ready, allowReplied, gateStartup, gateAllowedTool, skillPath;
  const h = await createSteerHarness(t, {
    prefix: 'bridge-steer-perm-',
    approvalPolicy: 'on-request',
    script: root => {
      prompt1Ready = join(root, 'prompt1-ready');
      allowReplied = join(root, 'allow-replied');
      gateStartup = join(root, 'gate-startup');
      gateAllowedTool = join(root, 'gate-allowed');
      return {
        onPrompt: `
          if (promptNum === 1) {
            emitUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] });
            emitUpdate({ sessionUpdate: 'config_option_update', configOptions: [] });
            fs.writeFileSync(${JSON.stringify(prompt1Ready)}, '');
            waitFile(${JSON.stringify(gateStartup)}).then(() => {
              if (activePromptId !== myId) return;
              activePromptId = null;
              send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
            });
          } else if (promptNum === 2) {
            send({ id: 'perm-allow', method: 'session/request_permission', params: {
              sessionId, toolCall: { toolCallId: 'approved-tool', title: 'Run approved tool', rawInput: {} },
              options: [{ optionId: 'opt-allow', kind: 'allow_once' }, { optionId: 'opt-deny', kind: 'reject_once' }],
            } });
          } else if (promptNum === 3) {
            send({ id: 'perm-deny', method: 'session/request_permission', params: {
              sessionId, toolCall: { toolCallId: 'denied-tool', title: 'Run denied tool', rawInput: {} },
              options: [{ optionId: 'opt-allow', kind: 'allow_once' }, { optionId: 'opt-deny', kind: 'reject_once' }],
            } });
          } else if (promptNum === 4) {
            activePromptId = null;
            send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
          }
        `,
        onLine: `
          else if (!method && id === 'perm-allow') {
            fs.writeFileSync(${JSON.stringify(allowReplied)}, '');
            waitFile(${JSON.stringify(gateAllowedTool)}).then(() => {
              emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'approved-tool', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] });
            });
          } else if (!method && id === 'perm-crossing') {
            send({ id: state.crossingReplyId, result: { stopReason: 'cancelled', usage: { totalTokens: 10 } } });
          }
        `,
        onCancel: `
          if (promptNum === 3) {
            state.crossingReplyId = replyId;
            send({ id: 'perm-crossing', method: 'session/request_permission', params: {
              sessionId, toolCall: { toolCallId: 'crossing-tool', title: 'Crossing tool', rawInput: {} },
              options: [{ optionId: 'opt-allow', kind: 'allow_once' }, { optionId: 'opt-deny', kind: 'reject_once' }],
            } });
          } else {
            send({ id: replyId, result: { stopReason: 'cancelled', usage: { totalTokens: 10 } } });
          }
        `,
      };
    },
    onSend: message => {
      if (message.method === 'item/tool/requestUserInput') {
        userInputItemIds.push(message.params.itemId);
        if (message.params.itemId === 'approved-tool') permAllowReq.resolve(message.id);
        if (message.params.itemId === 'denied-tool') permDenyReq.resolve(message.id);
      }
    },
    onCall: async method => {
      if (method === 'skills/list') {
        inSkills.resolve();
        await skillsGate.promise;
        return { data: [{ cwd: h.root, skills: [{ name: 'my:skill', path: skillPath, enabled: true, scope: 'user' }] }] };
      }
    },
  });
  const skillDir = join(h.root, 'my-skill');
  await mkdir(skillDir);
  skillPath = join(skillDir, 'SKILL.md');
  await writeFile(skillPath, '---\nname: my:skill\ndescription: test\n---\nbody\n');

  // 1. Queue steer during startup window (before session/prompt starts); awaits skills/list so $my:skill maps to /my-skill.
  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'p1' }] } });
  await inSkills.promise;
  const startupSteer = h.router.handle({ id: 2, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, input: [{ type: 'text', text: 'use $my:skill now' }] } });
  skillsGate.resolve();
  await startupSteer;
  await waitExists(prompt1Ready);
  await new Promise(resolve => setTimeout(resolve, 25));
  // Prompt 1 must NOT have been cancelled during startup window (even after setup updates).
  assert.equal((await h.readLog()).some(m => m.method === 'session/cancel'), false);
  await writeFile(gateStartup, '');

  // 2. Prompt 2 asks for permission; steer arrives while modal is open; Allow once waits for approved-tool to complete.
  const allowReqId = await permAllowReq.promise;
  await h.router.handle({ id: 3, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, input: [{ type: 'text', text: 'p3-after-allow' }] } });
  await h.router.handle({ id: allowReqId, result: { answers: { choice: { answers: ['Allow once'] } } } });
  await waitExists(allowReplied);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await h.readLog()).some(m => m.method === 'session/cancel'), false);
  await writeFile(gateAllowedTool, '');

  // 3. Prompt 3 asks for permission; steer arrives while modal is open; Deny once flushes reply BEFORE session/cancel.
  //    A crossing session/request_permission after session/cancel must return cancelled without prompting the user.
  const denyReqId = await permDenyReq.promise;
  await h.router.handle({ id: 4, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, input: [{ type: 'text', text: 'p4-after-deny' }] } });
  await h.router.handle({ id: denyReqId, result: { answers: { choice: { answers: ['Deny once'] } } } });
  await h.completed;

  const fullLog = await h.readLog();
  const prompts = fullLog.filter(m => m.method === 'session/prompt');
  assert.equal(prompts.length, 4);
  assert.deepEqual(prompts[1].params.prompt, [{ type: 'text', text: 'use /my-skill now' }]);
  assert.deepEqual(userInputItemIds, ['approved-tool', 'denied-tool']);
  assert.equal(fullLog.some(m => !m.method && m.id === 'perm-crossing' && m.result?.outcome?.outcome === 'cancelled'), true);
  const terminal = readState(h.dir, h.id).terminal;
  assert.equal(terminal.turn.status, 'completed');
  assert.equal(terminal.stopReason, 'end_turn');
  const denyReplyIdx = fullLog.findIndex(m => !m.method && m.id === 'perm-deny');
  const cancelAfterDenyIdx = fullLog.findIndex((m, i) => i > denyReplyIdx && m.method === 'session/cancel');
  assert.ok(denyReplyIdx > 0 && cancelAfterDenyIdx > denyReplyIdx);
  // Ensure no session/cancel was written between perm-deny request and its reply.
  assert.equal(fullLog.slice(0, denyReplyIdx).filter(m => m.method === 'session/cancel').length, 1);
});

test('Gemini /goal steer sends plain follow-up, resets stopReason and preserves liveTokens on Prompt 2 error, and Esc preempts queued steers', async t => {
  // Case 1: /goal Prompt 1 steer-cancelled (usage 100), Prompt 2 plain steer emits usage_update(150) then quota error.
  const sawStep1 = Promise.withResolvers();
  const h1 = await createSteerHarness(t, {
    prefix: 'bridge-steer-goal1-',
    supportsGoal: true,
    script: {
      cancelTokens: 100,
      onPrompt: `
        if (promptNum === 1) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step 1' } });
          emitUpdate({ sessionUpdate: 'usage_update', used: 100 });
        } else if (promptNum === 2) {
          emitUpdate({ sessionUpdate: 'usage_update', used: 150 });
          activePromptId = null;
          send({ id, error: { code: -32000, message: 'STOP_REASON_QUOTA_EXHAUSTED' } });
        }
      `,
    },
    onSend: message => { if (message.method === 'item/agentMessage/delta' && message.params.delta === 'step 1') sawStep1.resolve(); },
  });

  await h1.router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: h1.id, objective: 'Run goal', status: 'active' } });
  await sawStep1.promise;
  await h1.router.handle({ id: 2, method: 'turn/steer', params: { threadId: h1.id, expectedTurnId: h1.turnId, input: [{ type: 'text', text: 'change direction' }] } });
  const finished1 = await h1.completed;

  // Prompt 2 received plain steer text (no /goal prefix).
  const prompts1 = (await h1.readLog()).filter(m => m.method === 'session/prompt');
  assert.equal(prompts1.length, 2);
  assert.match(prompts1[0].params.prompt[0].text, /^\/goal /);
  assert.deepEqual(prompts1[1].params.prompt, [{ type: 'text', text: 'change direction' }]);
  // Prompt 2 error is classified as failed/usageLimited (not interrupted from stale Prompt 1 stopReason) with 250 tokens (not 100).
  assert.equal(finished1.status, 'failed');
  const state1 = readState(h1.dir, h1.id);
  assert.equal(state1.terminal.turn.status, 'failed');
  assert.equal(state1.terminal.stopReason, undefined);
  assert.equal(state1.goalRun.pendingStatus, 'usageLimited');
  assert.equal(state1.goalRun.liveTokens, 250);

  // Case 2: Outer Esc (turn/interrupt) preempts a queued steer while a tool is running.
  const toolStarted = Promise.withResolvers();
  const h2 = await createSteerHarness(t, {
    prefix: 'bridge-steer-esc-',
    script: {
      cancelTokens: 20,
      onPrompt: `emitUpdate({ sessionUpdate: 'tool_call', toolCallId: 'slow', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'sleep 99' } });`,
    },
    onSend: message => { if (message.method === 'item/started' && message.params.item.id === 'slow') toolStarted.resolve(); },
  });

  await h2.router.handle({ id: 10, method: 'turn/start', params: { threadId: h2.id, input: [{ type: 'text', text: 'run slow' }] } });
  await toolStarted.promise;
  await h2.router.handle({ id: 11, method: 'turn/steer', params: { threadId: h2.id, expectedTurnId: h2.turnId, clientUserMessageId: 'dropped-steer', input: [{ type: 'text', text: 'must not run' }] } });
  await h2.router.handle({ id: 12, method: 'turn/interrupt', params: { threadId: h2.id, turnId: h2.turnId } });
  await h2.completed;

  assert.equal((await h2.readLog()).filter(m => m.method === 'session/prompt').length, 1);
  assert.equal(h2.events.some(e => e.params?.item?.clientId === 'dropped-steer'), false);
});

async function until(check, timeoutMs = 90000) {
  const deadline = performance.now() + timeoutMs;
  while (!await check()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for: ${check}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// The idle clock moves only when the test calls the returned function, so a slow machine cannot trigger or delay a check-in.
function withIdleMs(t, ms) {
  const prev = process.env.CODEX_GEMINI_IDLE_MS;
  process.env.CODEX_GEMINI_IDLE_MS = String(ms);
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_GEMINI_IDLE_MS;
    else process.env.CODEX_GEMINI_IDLE_MS = prev;
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  return elapsed => t.mock.timers.tick(elapsed);
}

test('idle check-in resets on content chunks, ignores metadata heartbeats, and times out a silent check-in', async t => {
  const tick = withIdleMs(t, 160);
  let gateC1, gateC2, gateMeta;
  const h = await createSteerHarness(t, {
    prefix: 'bridge-idle-ordinary-',
    script: root => {
      gateC1 = join(root, 'gate-c1');
      gateC2 = join(root, 'gate-c2');
      gateMeta = join(root, 'gate-meta');
      return {
        onPrompt: `
          if (promptNum === 1) {
            const chunk = text => emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
            chunk('c0');
            waitFile(${JSON.stringify(gateC1)}).then(() => {
              chunk(' c1');
              return waitFile(${JSON.stringify(gateC2)});
            }).then(() => {
              chunk(' c2');
              return waitFile(${JSON.stringify(gateMeta)});
            }).then(() => {
              for (let beat = 1; beat <= 2; beat++) {
                emitUpdate({ sessionUpdate: 'usage_update', used: 10 });
                emitUpdate({ sessionUpdate: 'session_info_update', title: 'Heartbeat ' + beat });
              }
              sendBarrier('heartbeats-read');
            });
          }
        `,
      };
    },
  });

  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'start' }] } });
  // Content arrives every 80ms, so 240ms pass with no check-in.
  await h.sawDelta('c0');
  tick(80);
  await writeFile(gateC1, '');
  await h.sawDelta(' c1');
  tick(80);
  await writeFile(gateC2, '');
  await h.sawDelta(' c2');
  tick(80);
  assert.deepEqual(h.idleWarnings(), []);

  // Heartbeats halfway through the idle window do not restart it.
  await writeFile(gateMeta, '');
  await h.barrierPassed('heartbeats-read');
  tick(80);
  assert.equal(h.idleWarnings().length, 1);
  assert.match(h.idleWarnings()[0], /^Gemini produced no output for \d+s\./);

  await h.promptReceived(2);
  tick(160);
  assert.equal(h.idleWarnings()[1], 'Gemini is still idle after a check-in. Ending the turn.');
  await h.completed;

  const terminal = readState(h.dir, h.id).terminal;
  assert.equal(terminal.turn.status, 'completed');
  const fullLog = await h.readLog();
  const prompts = fullLog.filter(m => m.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.equal(new Set(prompts.map(p => p.params.sessionId)).size, 1);
  assert.match(prompts[1].params.prompt[0].text, /^\[bridge\] No output for \d+s\. If you are waiting on a background command, check its status now\. Run long commands in the foreground\.$/);

  const bridgeUsers = h.events.filter(e => e.method === 'item/completed' && e.params.item.type === 'userMessage' &&
    e.params.item.content?.[0]?.text?.startsWith('[bridge] '));
  assert.equal(bridgeUsers.length, 1);
  assert.equal(bridgeUsers[0].params.item.clientId, null);
});

test('idle check-in triggers on backgrounded run_command and pauses Gemini /goal turn with idleTimeout warning on second silence', async t => {
  const tick = withIdleMs(t, 120);
  const h = await createSteerHarness(t, {
    prefix: 'bridge-idle-goal-',
    supportsGoal: true,
    script: {
      onPrompt: `
        if (promptNum === 1) {
          emitUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-cmd', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'sleep 600' } });
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for background command' } });
          emitUpdate({ sessionUpdate: 'usage_update', used: 50 });
        } else if (promptNum === 2) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still idle' } });
          emitUpdate({ sessionUpdate: 'usage_update', used: 20 });
        }
      `,
    },
  });

  await h.router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: h.id, objective: 'Run tests', status: 'active' } });
  await h.sawDelta('Waiting for background command');
  tick(120);
  await h.sawDelta('Still idle');
  tick(120);
  await h.completed;

  assert.equal(h.goal.status, 'paused');
  const warnings = h.events.filter(e => e.method === 'warning').map(e => e.params.message);
  assert.ok(warnings.some(m => /^Gemini produced no output for \d+s\. It may be waiting on a background command\. Sending it a check-in prompt\.$/.test(m)));
  assert.ok(warnings.includes('Gemini is still idle after a check-in. Ending the turn.'));
  assert.ok(warnings.includes('Gemini goal paused: no output after a check-in prompt. Use /goal resume to continue.'));
  assert.equal(readState(h.dir, h.id).terminal.goalDirty, true);
});

test('idle check is blocked by an in-flight foreground tool and an open permission prompt', async t => {
  const tick = withIdleMs(t, 100);
  const toolStarted = Promise.withResolvers();
  const permReq = Promise.withResolvers();
  let gateTool;
  const h = await createSteerHarness(t, {
    prefix: 'bridge-idle-block-',
    approvalPolicy: 'on-request',
    script: root => {
      gateTool = join(root, 'gate-tool');
      return {
        onPrompt: `
          if (promptNum === 1) {
            emitUpdate({ sessionUpdate: 'tool_call', toolCallId: 'fg-cmd', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'npm test' } });
            waitFile(${JSON.stringify(gateTool)}).then(() => {
              emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'fg-cmd', status: 'completed', rawOutput: { output: 'ok', exit_code: 0 } });
              send({ id: 'perm-block', method: 'session/request_permission', params: {
                sessionId, toolCall: { toolCallId: 'p-block', title: 'Approve', rawInput: {} },
                options: [{ optionId: 'opt-allow', kind: 'allow_once' }, { optionId: 'opt-deny', kind: 'reject_once' }],
              } });
            });
          } else if (promptNum === 2) {
            emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'handled user steer' } });
            activePromptId = null;
            send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
          }
        `,
      };
    },
    onSend: message => {
      if (message.method === 'item/started' && message.params.item.id === 'fg-cmd') toolStarted.resolve();
      if (message.method === 'item/tool/requestUserInput' && message.params.itemId === 'p-block') permReq.resolve(message.id);
    },
  });

  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'run' }] } });
  await toolStarted.promise;
  tick(300);
  assert.deepEqual(h.idleWarnings(), []);
  assert.equal((await h.readLog()).some(m => m.method === 'session/cancel'), false);

  await writeFile(gateTool, '');
  const reqId = await permReq.promise;
  tick(300);
  assert.deepEqual(h.idleWarnings(), []);
  assert.equal((await h.readLog()).some(m => m.method === 'session/cancel'), false);

  // Closing the permission prompt with a queued user steer delivers the steer with no idle warning.
  await h.router.handle({ id: 2, method: 'turn/steer', params: { threadId: h.id, expectedTurnId: h.turnId, clientUserMessageId: 'u-steer', input: [{ type: 'text', text: 'user steer' }] } });
  await h.router.handle({ id: reqId, result: { answers: { choice: { answers: ['Deny once'] } } } });
  await h.completed;

  assert.equal(readState(h.dir, h.id).terminal.turn.status, 'completed');
  assert.deepEqual(h.idleWarnings(), []);
  const prompts = (await h.readLog()).filter(m => m.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[1].params.prompt, [{ type: 'text', text: 'user steer' }]);
});

test('Esc during check-in prompt yields interrupted with no second idle warning', async t => {
  const tick = withIdleMs(t, 120);
  const h = await createSteerHarness(t, {
    prefix: 'bridge-idle-esc-',
    script: {
      onPrompt: `
        if (promptNum === 1) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1' } });
          emitUpdate({ sessionUpdate: 'usage_update', used: 10 });
        } else if (promptNum === 2) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p2-checking' } });
        }
      `,
    },
  });

  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'start' }] } });
  await h.sawDelta('p1');
  tick(120);
  await h.sawDelta('p2-checking');
  await h.router.handle({ id: 2, method: 'turn/interrupt', params: { threadId: h.id, turnId: h.turnId } });
  await h.completed;

  assert.equal(readState(h.dir, h.id).terminal.turn.status, 'interrupted');
  assert.equal(h.events.some(e => e.method === 'warning' && /still idle|Gemini goal paused/.test(e.params.message)), false);
});

test('user steer during a silent check-in prompt cancels the check-in and delivers the steer without hanging', async t => {
  const tick = withIdleMs(t, 250);
  const h = await createSteerHarness(t, {
    prefix: 'bridge-idle-steer-silent-',
    script: {
      onPrompt: `
        if (promptNum === 1) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1' } });
        } else if (promptNum === 3) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered after silent check-in' } });
          activePromptId = null;
          send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 15 } } });
        }
      `,
    },
  });

  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'start' }] } });
  await h.sawDelta('p1');
  tick(250);
  await h.promptReceived(2);
  await h.router.handle({
    id: 2, method: 'turn/steer',
    params: { threadId: h.id, expectedTurnId: h.turnId, clientUserMessageId: 'unblock-steer', input: [{ type: 'text', text: 'user follow-up' }] },
  });
  await h.completed;

  assert.equal(readState(h.dir, h.id).terminal.turn.status, 'completed');
  const prompts = (await h.readLog()).filter(m => m.method === 'session/prompt');
  assert.equal(prompts.length, 3);
  assert.match(prompts[1].params.prompt[0].text, /^\[bridge\] No output for \d+s\./);
  assert.deepEqual(prompts[2].params.prompt, [{ type: 'text', text: 'user follow-up' }]);
  assert.equal(h.events.some(e => e.method === 'warning' && /still idle/.test(e.params.message)), false);
  assert.equal(h.events.some(e => e.method === 'item/completed' && e.params.item.clientId === 'unblock-steer'), true);
});

test('/goal pause and thread/unsubscribe on a goal turn emit no goal pause warning', async t => {
  const makeGoalCase = async (prefix, stopAction) => {
    const sawOutput = Promise.withResolvers();
    const h = await createSteerHarness(t, {
      prefix,
      supportsGoal: true,
      script: {
        cancelTokens: 50,
        onPrompt: `emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'running' } });`,
      },
      onSend: message => {
        if (message.method === 'item/agentMessage/delta' && message.params.delta === 'running') sawOutput.resolve();
      },
    });
    await h.router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: h.id, objective: 'Work', status: 'active' } });
    await sawOutput.promise;
    await stopAction(h);
    await h.completed;
    return h.events.filter(e => e.method === 'warning' && e.params.message.startsWith('Gemini goal paused'));
  };

  assert.deepEqual(
    await makeGoalCase('bridge-goal-pause-nowarn-', async h => {
      const pausing = h.router.handle({ id: 2, method: 'thread/goal/set', params: { threadId: h.id, status: 'paused' } });
      await h.router.handle({ id: 3, method: 'turn/interrupt', params: { threadId: h.id, turnId: h.turnId } });
      await pausing;
    }),
    [],
  );
  assert.deepEqual(
    await makeGoalCase('bridge-goal-unsub-nowarn-', h =>
      h.router.handle({ id: 2, method: 'thread/unsubscribe', params: { threadId: h.id } })),
    [],
  );
});

test('switching to Claude after a paused Gemini goal injects a developer note once per paused run and re-injects after resume and Esc', async t => {
  const longObjective = 'Ship feature: ' + 'x'.repeat(220);
  const injected = [];
  let failInjectOnce = true;
  const sawResumed = Promise.withResolvers();
  let h;
  h = await createSteerHarness(t, {
    prefix: 'bridge-goal-switch-note-',
    supportsGoal: true,
    goal: {
      objective: longObjective,
      tokenBudget: null,
      status: 'paused',
      tokensUsed: 100,
      timeUsedSeconds: 5,
      createdAt: 1700003200,
      updatedAt: 1700003200,
    },
    script: {
      cancelTokens: 180,
      onPrompt: `
        emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed step' } });
        emitUpdate({ sessionUpdate: 'usage_update', used: 180 });
      `,
    },
    onSend: message => {
      if (message.method === 'item/agentMessage/delta' && message.params.delta === 'resumed step') sawResumed.resolve();
    },
    onCall: async (method, params) => {
      if (method === 'thread/inject_items') {
        if (failInjectOnce) {
          failInjectOnce = false;
          throw new Error('inject unavailable');
        }
        injected.push(params);
        return {};
      }
    },
    recover: async threadId => {
      const state = readState(h.dir, threadId);
      if (!state.terminal) return;
      const saved = state.terminal;
      const segments = [...state.segments, {
        agyConversationId: saved.agyConversationId,
        afterCodexTurnId: null,
        cwd: saved.cwd,
        importedStepCount: 0,
        syncedStepCount: 1,
        goalDirty: true,
        display: [{ turnId: saved.turnId, turn: saved.turn }],
      }];
      updateThreadState(h.dir, threadId, { terminal: undefined, segments });
    },
  });

  updateThreadState(h.dir, h.id, {
    goalUsageOffset: { createdAt: h.goal.createdAt, tokensUsed: 420, timeUsedSeconds: 95, lastAccountedTurnId: 'run-1' },
  });

  // 1. A failed note injection keeps the model switch non-failing, warns once, and retries on the next switch.
  await h.router.handle({ id: 10, method: 'thread/settings/update', params: { threadId: h.id, model: 'anthropic/claude' } });
  assert.equal(injected.length, 0);
  assert.equal(readState(h.dir, h.id).goalNoteFor, undefined);
  assert.equal(
    h.events.filter(e => e.method === 'warning' && e.params.threadId === h.id && /paused Gemini goal note/.test(e.params.message)).length,
    1,
  );

  await h.router.handle({ id: 11, method: 'thread/settings/update', params: { threadId: h.id, model: 'gemini/gemini-4-neon' } });
  await h.router.handle({ id: 1, method: 'thread/settings/update', params: { threadId: h.id, model: 'anthropic/claude' } });
  assert.equal(injected.length, 1);
  assert.equal(injected[0].items.length, 1);
  assert.deepEqual(injected[0].items[0], {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: buildGoalPauseNote(h.goal, { tokensUsed: 420, timeUsedSeconds: 95 }) }],
  });
  assert.equal(readState(h.dir, h.id).goalNoteFor, 'run-1');

  // Re-importing back into Gemini strips the injected developer note.
  const reimport = importableConversation(fromResponses([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Start work' }] },
    injected[0].items[0],
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continuing.' }] },
  ]), []);
  assert.deepEqual(reimport.entries.map(e => e.role), ['user', 'assistant']);

  // 2. Switching back to Gemini and to Claude again without a new goal run does not inject again.
  await h.router.handle({ id: 2, method: 'thread/settings/update', params: { threadId: h.id, model: 'gemini/gemini-4-neon' } });
  await h.router.handle({ id: 3, method: 'thread/settings/update', params: { threadId: h.id, model: 'anthropic/claude' } });
  assert.equal(injected.length, 1);

  // 3. Switch back to Gemini, /goal resume, press Esc -> emits cumulative pause warning; switch to Claude -> injects again.
  await h.router.handle({ id: 4, method: 'thread/settings/update', params: { threadId: h.id, model: 'gemini/gemini-4-neon' } });
  await h.router.handle({ id: 5, method: 'thread/goal/set', params: { threadId: h.id, status: 'active' } });
  await sawResumed.promise;
  const resumedTurnId = h.turnId;
  await h.router.handle({ id: 6, method: 'turn/interrupt', params: { threadId: h.id, turnId: resumedTurnId } });
  await h.completed;

  const pauseWarnings = h.events.filter(e => e.method === 'warning' && e.params.message.startsWith('Gemini goal paused'));
  assert.equal(pauseWarnings.length, 1);
  const warnMatch = /^Gemini goal paused \(700 tokens, (\d+)m(\d{2})s\)\. Use \/goal resume to continue\.$/.exec(pauseWarnings[0].params.message);
  assert.ok(warnMatch, pauseWarnings[0].params.message);
  assert.ok(Number(warnMatch[1]) * 60 + Number(warnMatch[2]) >= 100);

  await h.router.handle({ id: 7, method: 'thread/settings/update', params: { threadId: h.id, model: 'anthropic/claude' } });
  assert.equal(injected.length, 2);
  assert.equal(injected[1].items[0].role, 'developer');
  const noteMatch = /Gemini used 600 tokens over (\d+)m(\d{2})s\./.exec(injected[1].items[0].content[0].text);
  assert.ok(noteMatch, injected[1].items[0].content[0].text);
  assert.ok(Number(noteMatch[1]) * 60 + Number(noteMatch[2]) >= 95);
  assert.equal(readState(h.dir, h.id).goalNoteFor, resumedTurnId);
});

test('fully silent prompt allows idle check-in and queued steer cancel after 2x idleMs', async t => {
  const tick = withIdleMs(t, 120);
  const h1 = await createSteerHarness(t, {
    prefix: 'bridge-silent-checkin-',
    script: {
      onPrompt: `
        if (promptNum === 2) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } });
          activePromptId = null;
          send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
        }
      `,
    },
  });

  await h1.router.handle({ id: 1, method: 'turn/start', params: { threadId: h1.id, input: [{ type: 'text', text: 'silent' }] } });
  await h1.promptReceived(1);
  tick(180);
  assert.deepEqual(h1.idleWarnings(), []);
  tick(60);
  assert.equal(h1.idleWarnings().length, 1);
  await h1.completed;
  const prompts1 = (await h1.readLog()).filter(m => m.method === 'session/prompt');
  assert.equal(prompts1.length, 2);
  assert.match(prompts1[1].params.prompt[0].text, /^\[bridge\] No output for \d+s\./);
  assert.equal(readState(h1.dir, h1.id).terminal.turn.status, 'completed');

  // A user steer queued during a fully silent prompt waits for the 2x idleMs window then cancels and delivers.
  let gateBarrier;
  const h2 = await createSteerHarness(t, {
    prefix: 'bridge-silent-steer-',
    script: root => {
      gateBarrier = join(root, 'gate-barrier');
      return {
        onPrompt: `
          if (promptNum === 1) {
            waitFile(${JSON.stringify(gateBarrier)}).then(() => sendBarrier('still-silent'));
          } else if (promptNum === 2) {
            emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered ok' } });
            activePromptId = null;
            send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
          }
        `,
      };
    },
  });

  await h2.router.handle({ id: 10, method: 'turn/start', params: { threadId: h2.id, input: [{ type: 'text', text: 'silent-2' }] } });
  await h2.promptReceived(1);
  await h2.router.handle({
    id: 11, method: 'turn/steer',
    params: { threadId: h2.id, expectedTurnId: h2.turnId, clientUserMessageId: 'silent-steer', input: [{ type: 'text', text: 'wake up' }] },
  });
  tick(180);
  await writeFile(gateBarrier, '');
  await h2.barrierPassed('still-silent');
  assert.equal((await h2.readLog()).some(m => m.method === 'session/cancel'), false);
  tick(60);
  await h2.completed;
  const log2 = await h2.readLog();
  const prompts2 = log2.filter(m => m.method === 'session/prompt');
  assert.equal(prompts2.length, 2);
  assert.deepEqual(prompts2[1].params.prompt, [{ type: 'text', text: 'wake up' }]);
  assert.deepEqual(h2.idleWarnings(), []);
});

test('steer cancel racing with a refusal stopReason breaks out and preserves refused: true', async t => {
  const sawChunk = Promise.withResolvers();
  const h = await createSteerHarness(t, {
    prefix: 'bridge-steer-refusal-race-',
    script: {
      onPrompt: `
        if (promptNum === 1) {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cannot comply.' } });
        }
      `,
      onCancel: `
        send({ id: replyId, result: { stopReason: 'refusal', usage: { totalTokens: 15 } } });
      `,
    },
    onSend: message => {
      if (message.method === 'item/agentMessage/delta' && message.params.delta === 'Cannot comply.') sawChunk.resolve();
    },
  });

  await h.router.handle({ id: 1, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'restricted' }] } });
  await sawChunk.promise;
  await h.router.handle({
    id: 2, method: 'turn/steer',
    params: { threadId: h.id, expectedTurnId: h.turnId, clientUserMessageId: 'should-not-run', input: [{ type: 'text', text: 'follow up' }] },
  });
  await h.completed;

  const prompts = (await h.readLog()).filter(m => m.method === 'session/prompt');
  assert.equal(prompts.length, 1);
  const terminal = readState(h.dir, h.id).terminal;
  assert.equal(terminal.stopReason, 'refusal');
  assert.equal(terminal.refused, true);
  assert.equal(terminal.turn.status, 'completed');
  assert.equal(h.events.some(e => e.params?.item?.clientId === 'should-not-run'), false);
});

test('early turn/steer waiting on skills/list rejects with -32600 if turn ends first', async t => {
  const hungSkills = Promise.withResolvers();
  const inSkills = Promise.withResolvers();
  const h = await createSteerHarness(t, {
    prefix: 'bridge-steer-early-abort-',
    script: { onPrompt: '' },
    onCall: async method => {
      if (method === 'skills/list') { inSkills.resolve(); return hungSkills.promise; }
    },
  });
  await h.router.handle({ id: 10, method: 'turn/start', params: { threadId: h.id, input: [{ type: 'text', text: 'start' }] } });
  await inSkills.promise;
  const waitingSteer = h.router.handle({
    id: 11, method: 'turn/steer',
    params: { threadId: h.id, expectedTurnId: h.turnId, input: [{ type: 'text', text: 'too early' }] },
  });
  await h.router.handle({ id: 12, method: 'turn/interrupt', params: { threadId: h.id, turnId: h.turnId } });
  await assert.rejects(waitingSteer, error => error.code === -32600 && /ended/.test(error.message));
  hungSkills.reject(new Error('done'));
  await h.completed;
});

test('runGeminiTurn passes translated config/read mcp_servers to session/new and skips filtered servers', async t => {
  const mcpConfig = {
    config: {
      mcp_servers: {
        local_stdio: { command: 'node', args: ['srv.mjs'], env: { FOO: 'bar' }, cwd: '/ignored', enabled: true },
        remote_http: { url: 'https://example.com/mcp', http_headers: { 'X-Api': 'secret' }, enabled: true },
        filtered_allow: { command: 'node', args: ['blocked.mjs'], enabled_tools: [], enabled: true },
        disabled_srv: { command: 'node', args: ['off.mjs'], enabled: false },
      },
    },
  };
  const configCalls = [];
  const hNew = await createSteerHarness(t, {
    prefix: 'bridge-mcp-new-',
    capabilities: { loadSession: true, mcpCapabilities: { http: true } },
    script: {
      onPrompt: `
        activePromptId = null;
        send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 5 } } });
      `,
    },
    onCall: async (method, params) => {
      if (method === 'config/read') { configCalls.push(params); return mcpConfig; }
    },
  });

  await hNew.router.handle({ id: 1, method: 'turn/start', params: { threadId: hNew.id, input: [{ type: 'text', text: 'hi' }] } });
  await hNew.completed;

  assert.deepEqual(configCalls, [{ cwd: hNew.root, includeLayers: false }]);
  const newCall = (await hNew.readLog()).find(m => m.method === 'session/new');
  assert.deepEqual(newCall?.params?.mcpServers, [
    { name: 'local_stdio', command: 'node', args: ['srv.mjs'], env: [{ name: 'FOO', value: 'bar' }] },
    { type: 'http', name: 'remote_http', url: 'https://example.com/mcp', headers: [{ name: 'X-Api', value: 'secret' }] },
  ]);
  assert.ok(hNew.events.some(e => e.method === 'warning' && /local_stdio.*cwd="\/ignored"/.test(e.params.message)));
  assert.ok(hNew.events.some(e => e.method === 'warning' && e.params.message === 'Skipped MCP server "filtered_allow" for Gemini because Antigravity cannot enforce its Codex tool filters.'));
});

test('thread/resume with a non-Gemini -m model clears Gemini selection and injects the paused goal note', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-resume-goal-note-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const pausedGoal = {
    objective: 'Finish migration',
    status: 'paused',
    tokensUsed: 120,
    timeUsedSeconds: 10,
    createdAt: 1700004400,
    updatedAt: 1700004410,
  };
  const offset = { createdAt: pausedGoal.createdAt, tokensUsed: 350, timeUsedSeconds: 45, lastAccountedTurnId: 'goal-turn-1' };
  updateThreadState(dir, id, {
    selection: { model, effort: 'low' },
    goalUsageOffset: offset,
  });

  const injected = [];
  const router = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }] },
    dir,
    send: () => {},
    call: async (method, params) => {
      if (method === 'thread/goal/get') return { goal: pausedGoal };
      if (method === 'thread/inject_items') {
        injected.push(params);
        return {};
      }
      return {};
    },
  });
  t.after(() => router.close());
  const base = { thread: { id, path: join(root, 'rollout.jsonl') }, model: 'anthropic/claude', cwd: root };

  const res = await router.opened('thread/resume', { model: 'anthropic/claude' }, base);
  assert.equal(res.model, 'anthropic/claude');
  assert.equal(readState(dir, id).selection, null);
  assert.equal(readState(dir, id).goalNoteFor, 'goal-turn-1');
  assert.equal(injected.length, 1);
  assert.deepEqual(injected[0].items, [{
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: buildGoalPauseNote(pausedGoal, offset) }],
  }]);
});

test('disconnect while opened() awaits injectPausedGoalNote in shared mode leaks no subscriber or writer and broadcasts no warning', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-opened-disconnect-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const offset = { createdAt: 1700004500, tokensUsed: 200, timeUsedSeconds: 30, lastAccountedTurnId: 'goal-turn-1' };
  updateThreadState(dir, id, {
    selection: { model, effort: 'low' },
    goalUsageOffset: offset,
  });

  const shared = sharedGeminiRuntime('/unused');
  t.after(async () => { await shared.close(); await rm(root, { recursive: true, force: true }); });
  const base = { thread: { id, path: join(root, 'rollout.jsonl') }, model: 'anthropic/claude', cwd: root };

  // Peer client subscribed to the same shared thread must not receive a bogus disconnect warning.
  const peerEvents = [];
  const peerSend = message => peerEvents.push(message);
  shared.subscribe(id, peerSend);

  const inGoalGet1 = Promise.withResolvers();
  const goalGate1 = Promise.withResolvers();
  const clientEvents1 = [];
  const router1 = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }] },
    dir,
    shared,
    send: message => clientEvents1.push(message),
    call: async method => {
      if (method === 'thread/goal/get') {
        inGoalGet1.resolve();
        return goalGate1.promise;
      }
      return {};
    },
  });

  const pendingOpen1 = router1.opened('thread/resume', { model: 'anthropic/claude' }, base);
  await inGoalGet1.promise;
  assert.equal(shared.writers.has(id), true);

  await router1.close();
  goalGate1.reject(new Error('client disconnected'));
  assert.equal(await pendingOpen1, base);

  assert.deepEqual(peerEvents, []);
  assert.deepEqual(clientEvents1, []);

  // Confirm disconnected router did not subscribe to shared broadcasts, and detaching peer releases the writer.
  shared.publish({ method: 'warning', params: { threadId: id, message: 'probe' } });
  assert.equal(clientEvents1.length, 0);
  assert.equal(peerEvents.length, 1);

  shared.detach(id, peerSend);
  assert.equal(shared.writers.has(id), false);
  assert.equal(shared.threads.has(id), false);

  // Solo client disconnecting while awaiting injectPausedGoalNote also releases its writer immediately.
  const inGoalGet2 = Promise.withResolvers();
  const goalGate2 = Promise.withResolvers();
  const router2 = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }] },
    dir,
    shared,
    send: () => {},
    call: async method => {
      if (method === 'thread/goal/get') {
        inGoalGet2.resolve();
        return goalGate2.promise;
      }
      return {};
    },
  });

  const pendingOpen2 = router2.opened('thread/resume', { model: 'anthropic/claude' }, base);
  await inGoalGet2.promise;
  assert.equal(shared.writers.has(id), true);

  await router2.close();
  goalGate2.reject(new Error('client disconnected'));
  assert.equal(await pendingOpen2, base);
  assert.equal(shared.writers.has(id), false);
  assert.equal(shared.threads.has(id), false);

  // Calling opened() after close() returns base without acquiring a writer.
  assert.equal(await router2.opened('thread/resume', { model: 'anthropic/claude' }, base), base);
  assert.equal(shared.writers.has(id), false);
});

test('opened() skips paused goal note injection when pendingSync, terminal, or goalRun is present on disk', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-opened-dirty-skip-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const model = 'gemini/gemini-4-neon';
  const offset = { createdAt: 1700004600, tokensUsed: 300, timeUsedSeconds: 40, lastAccountedTurnId: 'goal-turn-1' };

  const dirtyPatches = [
    { segments: [{ agyConversationId: randomUUID(), pendingSync: { batch: 'b1', items: [], keys: [] } }] },
    { terminal: { turnId: 'goal-turn-1', turn: { id: 'goal-turn-1', status: 'completed', items: [] } } },
    { goalRun: { turnId: 'goal-turn-1', startedAt: 1700004600, liveTokens: 10, codexCreatedAt: offset.createdAt, pendingStatus: 'paused' } },
  ];

  for (const patch of dirtyPatches) {
    const id = randomUUID();
    updateThreadState(dir, id, {
      selection: { model, effort: 'low' },
      goalUsageOffset: offset,
      ...patch,
    });
    const calls = [];
    const router = geminiRouting({
      backend: { families: [{ model, ids: { low: 'neon-low' } }] },
      dir,
      send: () => {},
      call: async method => { calls.push(method); return {}; },
    });
    t.after(() => router.close());
    const base = { thread: { id, path: join(root, 'rollout.jsonl') }, model: 'anthropic/claude', cwd: root };

    const res = await router.opened('thread/resume', { model: 'anthropic/claude' }, base);
    assert.equal(res.model, 'anthropic/claude');
    assert.deepEqual(calls, []);
    assert.equal(readState(dir, id).goalNoteFor, undefined);
    await router.close();
  }
});

test('turn/start replies immediately during refreshGemini, lets Escape interrupt it, and aborts turn start if the client closes during setup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-turn-start-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const model = 'gemini/gemini-4-neon';
  const id = randomUUID();
  const rollout = join(root, 'rollout.jsonl');
  await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');

  const refreshGate = Promise.withResolvers();
  const backend = { families: [{ model, ids: { low: 'neon-low' } }], facts: {}, refreshing: refreshGate.promise };
  const sent = [];
  const router = geminiRouting({ backend, dir, send: msg => sent.push(msg), call: async () => ({}) });
  t.after(async () => { refreshGate.resolve(); await router.close(); });

  await router.opened('thread/start', { model }, {
    thread: { id, path: rollout }, model: 'anthropic/claude', cwd: root,
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never',
  });

  // turn/start must reply before refreshGemini settles so the TUI does not freeze.
  const handled = await router.handle({
    id: 1, method: 'turn/start',
    params: { threadId: id, input: [{ type: 'text', text: 'hello' }] },
  });
  assert.equal(handled, true);
  const reply = sent.find(m => m.id === 1);
  assert.ok(reply?.result?.turn?.id);
  assert.equal(router.isBusy(id), true);

  // Interrupting while refreshGemini is pending ends the turn as interrupted without waiting for refreshGemini.
  await router.handle({ id: 2, method: 'turn/interrupt', params: { threadId: id, turnId: reply.result.turn.id } });
  const deadline = Date.now() + 2000;
  let completed;
  while (!completed && Date.now() < deadline) {
    completed = sent.find(m => m.method === 'turn/completed');
    if (!completed) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(completed?.params?.turn?.status, 'interrupted');
  assert.equal(completed?.params?.turn?.error, null);
  assert.equal(router.isBusy(id), false);

  // A failed refreshGemini completes the turn as failed after replying to turn/start.
  const failRefresh = Promise.withResolvers();
  failRefresh.promise.catch(() => {});
  backend.refreshing = failRefresh.promise;
  sent.length = 0;
  await router.handle({
    id: 3, method: 'turn/start',
    params: { threadId: id, input: [{ type: 'text', text: 'fail refresh' }] },
  });
  assert.ok(sent.find(m => m.id === 3)?.result?.turn?.id);
  failRefresh.reject(new Error('Verification failed'));
  let failed;
  const failDeadline = Date.now() + 2000;
  while (!failed && Date.now() < failDeadline) {
    failed = sent.find(m => m.method === 'turn/completed');
    if (!failed) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(failed?.params?.turn?.status, 'failed');
  assert.match(failed?.params?.turn?.error?.message ?? '', /Verification failed/);
  assert.equal(router.isBusy(id), false);
  await router.close();

  // Disconnecting while awaiting openSharedWriter must not start an orphaned Gemini turn.
  const writerEntered = Promise.withResolvers();
  const writerGate = Promise.withResolvers();
  let writerClosed = false;
  const shared = sharedGeminiRuntime(join(root, 'unused.sock'));
  shared.openWriter = () => {
    writerEntered.resolve();
    return writerGate.promise;
  };
  const sharedSent = [];
  const sharedRouter = geminiRouting({
    backend: { families: [{ model, ids: { low: 'neon-low' } }], facts: {} },
    dir, shared, send: msg => sharedSent.push(msg), call: async () => ({}),
  });
  await sharedRouter.opened('thread/start', { model }, {
    thread: { id, path: rollout }, model: 'anthropic/claude', cwd: root,
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never',
  });
  const starting = sharedRouter.handle({
    id: 4, method: 'turn/start',
    params: { threadId: id, input: [{ type: 'text', text: 'closed mid-start' }] },
  });
  await writerEntered.promise;
  assert.equal(shared.starting.has(id), true);
  await sharedRouter.close();
  writerGate.resolve({ call: async () => ({}), close: () => { writerClosed = true; } });
  await starting;
  assert.equal(writerClosed, true);
  assert.equal(shared.starting.has(id), false);
  assert.equal(shared.running.has(id), false);
  assert.equal(sharedSent.length, 0);
});

test('startGoalTurn handles pending refreshGemini with stale supportsGoal and publishes paused goal on mid-activation disconnect', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-goal-refresh-disconnect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads');
  await mkdir(dir);
  const model = 'gemini/gemini-4-neon';
  const id = randomUUID();
  const rollout = join(root, 'rollout.jsonl');
  await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');

  // Cached supportsGoal is false, but a refresh is pending. Activation must reply immediately and allow Escape.
  const refreshGate = Promise.withResolvers();
  const backend = { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal: false }, refreshing: refreshGate.promise };
  const sent = [];
  let codexGoal = null;
  const router = geminiRouting({
    backend, dir,
    send: msg => sent.push(msg),
    call: async (method, params) => {
      if (method === 'thread/goal/get') return { goal: codexGoal };
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/goal/set') {
        codexGoal = {
          objective: params.objective ?? codexGoal?.objective ?? 'Obj',
          status: params.status ?? 'paused',
          tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1700000000, updatedAt: 1700000000,
        };
        return { goal: codexGoal };
      }
      return {};
    },
  });
  t.after(async () => { refreshGate.resolve(); await router.close(); });

  await router.opened('thread/start', { model }, {
    thread: { id, path: rollout }, model: 'anthropic/claude', cwd: root,
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never',
  });

  await router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: id, objective: 'Run goal', status: 'active' } });
  const goalReply = sent.find(m => m.id === 1);
  assert.equal(goalReply?.result?.goal?.status, 'active');
  const started = sent.find(m => m.method === 'turn/started');
  assert.ok(started?.params?.turn?.id);

  // Interrupting during pending refresh pauses the goal and completes the turn as interrupted.
  await router.handle({ id: 2, method: 'turn/interrupt', params: { threadId: id, turnId: started.params.turn.id } });
  const deadline = Date.now() + 2000;
  let completed;
  while (!completed && Date.now() < deadline) {
    completed = sent.find(m => m.method === 'turn/completed');
    if (!completed) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(completed?.params?.turn?.status, 'interrupted');
  assert.equal(codexGoal?.status, 'paused');
  assert.equal(readState(dir, id).goalRun, null);
  assert.equal(router.isBusy(id), false);

  // A refresh failure during goal activation fails the turn and pauses the goal.
  const failRefresh = Promise.withResolvers();
  failRefresh.promise.catch(() => {});
  backend.refreshing = failRefresh.promise;
  sent.length = 0;
  await router.handle({ id: 3, method: 'thread/goal/set', params: { threadId: id, status: 'active' } });
  assert.equal(sent.find(m => m.id === 3)?.result?.goal?.status, 'active');
  failRefresh.reject(new Error('Goal refresh failed'));
  let failed;
  const failDeadline = Date.now() + 2000;
  while (!failed && Date.now() < failDeadline) {
    failed = sent.find(m => m.method === 'turn/completed');
    if (!failed) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(failed?.params?.turn?.status, 'failed');
  assert.match(failed?.params?.turn?.error?.message ?? '', /Goal refresh failed/);
  assert.equal(codexGoal?.status, 'paused');
  assert.equal(readState(dir, id).goalRun, null);
  await router.close();

  // Disconnecting during pending thread/goal/set publishes the paused goal to remaining subscribers.
  const id2 = randomUUID();
  const rollout2 = join(root, 'rollout2.jsonl');
  await writeFile(rollout2, JSON.stringify({ type: 'session_meta', payload: { id: id2 } }) + '\n');
  const shared = sharedGeminiRuntime(join(root, 'unused2.sock'));
  const goalSetEntered = Promise.withResolvers();
  const goalSetGate = Promise.withResolvers();
  let writerClosed = false;
  shared.openWriter = async () => ({
    call: async (method, params) => {
      if (method === 'thread/goal/set') {
        goalSetEntered.resolve();
        const saved = await goalSetGate.promise;
        return { goal: saved };
      }
      return {};
    },
    close: () => { writerClosed = true; },
  });
  const sharedBackend = { families: [{ model, ids: { low: 'neon-low' } }], facts: { supportsGoal: true } };
  const peerEvents = [];
  const base2 = {
    thread: { id: id2, path: rollout2 }, model: 'anthropic/claude', cwd: root,
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never',
  };
  const owner = geminiRouting({
    backend: sharedBackend, dir, shared, send: () => {},
    call: async method => {
      if (method === 'thread/goal/get') return { goal: null };
      if (method === 'thread/turns/list') return { data: [] };
      return {};
    },
  });
  const peer = geminiRouting({ backend: sharedBackend, dir, shared, send: msg => peerEvents.push(msg), call: async () => ({}) });
  t.after(() => peer.close());

  await owner.opened('thread/start', { model }, base2);
  await peer.opened('thread/resume', {}, base2);

  const activating = owner.handle({ id: 10, method: 'thread/goal/set', params: { threadId: id2, objective: 'Shared goal', status: 'active' } });
  await goalSetEntered.promise;
  assert.equal(shared.activatingGoals.has(id2), true);
  await owner.close();
  goalSetGate.resolve({
    objective: 'Shared goal', status: 'paused', tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1700000100, updatedAt: 1700000100,
  });
  await activating;

  assert.equal(writerClosed, true);
  assert.equal(shared.activatingGoals.has(id2), false);
  assert.equal(shared.starting.has(id2), false);
  assert.equal(shared.running.has(id2), false);
  assert.equal(readState(dir, id2).goalRun, null);
  const pausedUpdate = peerEvents.findLast(m => m.method === 'thread/goal/updated');
  assert.equal(pausedUpdate?.params?.goal?.status, 'paused');
});

test('routeCodex allows active Gemini thread resume with matching cwd and rejects mismatched cwd', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-active-resume-cwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'threads'));
  const id = randomUUID();
  const rollout = join(root, 'rollout.jsonl');
  await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  const model = 'gemini/gemini-4-neon';
  const shared = sharedGeminiRuntime(join(root, 'unused.sock'));
  const choice = { model, effort: 'low', acpModel: 'neon-low' };
  const threadSettings = {
    model: 'anthropic/claude', cwd: root, sandbox: { type: 'dangerFullAccess' }, sandboxPolicy: { type: 'dangerFullAccess' },
    approvalPolicy: 'never', reasoningEffort: 'low',
    collaborationMode: { mode: 'default', settings: { model: 'anthropic/claude', reasoning_effort: 'low', developer_instructions: null } },
  };
  shared.threads.set(id, { path: rollout, settings: threadSettings, choice });
  shared.running.set(id, {
    id: 'active-turn', choice, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', cwd: root,
    controller: new AbortController(), steer: { queue: [], closed: false },
  });

  const resumeForwarded = [];
  const h = createRouteHarness({
    env: { CODEX_PI_STATE_KEY_FILE: join(root, 'reasoning.key') },
    gemini: { families: [{ model, ids: { low: 'neon-low' } }], facts: {} },
    shared,
    launch: { sandbox: 'danger-full-access', settings: { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' } },
    onWrite(msg, reply) {
      if (msg.method === 'thread/resume') {
        resumeForwarded.push(msg.params);
        reply({ id: msg.id, result: { ...threadSettings, thread: { id, path: rollout, turns: [] } } });
      } else {
        reply({ id: msg.id, result: {} });
      }
    },
  });
  t.after(() => h.close());

  const mismatch = await h.rpc(1, 'thread/resume', { threadId: id, cwd: join(root, 'other') });
  assert.match(mismatch.error?.message ?? '', /Resume the active Gemini thread by ID without overrides/);
  assert.equal(resumeForwarded.length, 0);

  const ok = await h.rpc(2, 'thread/resume', { threadId: id, cwd: root });
  assert.equal(ok.error, undefined);
  assert.equal(ok.result.model, model);
  assert.equal(resumeForwarded.length, 1);
  assert.equal(resumeForwarded[0].cwd, undefined);
});

test('a resume that fails after changing permissions still reports the new permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-resume-failed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const model = 'gemini/gemini-4-neon';
  const settings = { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' };
  const h = createRouteHarness({
    env: { CODEX_PI_STATE_KEY_FILE: join(root, 'reasoning.key') },
    gemini: { families: [{ model, ids: { low: 'neon-low' } }], facts: {} },
    explicitModel: model,
    launch: { sandbox: 'danger-full-access', settings },
    onWrite(msg, reply) {
      if (msg.method === 'thread/resume') {
        reply({ id: msg.id, result: { model: 'anthropic/claude', cwd: root, sandbox: settings.sandboxPolicy, approvalPolicy: 'never', thread: { id, path: join(root, 'rollout.jsonl'), turns: [] } } });
      } else if (msg.method === 'thread/settings/update') {
        reply({ id: msg.id, result: {} });
        reply({ method: 'thread/settings/updated', params: { threadId: id, threadSettings: { model: 'anthropic/claude', ...settings } } });
      } else reply({ id: msg.id, error: { code: -32000, message: 'goal store is busy' } });
    },
  });
  t.after(() => h.close());

  assert.match((await h.rpc(1, 'thread/resume', { threadId: id })).error.message, /goal store is busy/);
  assert.equal(h.sent.find(message => message.method === 'thread/settings/updated')?.params.threadSettings.approvalPolicy, 'never');
});

test('Gemini /goal waits for a stopping Gemini turn, and replies during a Codex turn or a normal Gemini turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-goal-race-'));
  const dir = join(root, 'threads');
  await mkdir(dir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const model = 'gemini/gemini-4-neon';
  const fakeAgy = join(root, 'fake-agy');
  const agyScript = `#!/usr/bin/env node
    let activeId;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
      else if (method === 'session/new') console.log(JSON.stringify({ id, result: { sessionId: '${randomUUID()}' } }));
      else if (method === 'session/load') console.log(JSON.stringify({ id, result: {} }));
      else if (method === 'session/list') console.log(JSON.stringify({ id, result: { sessions: [] } }));
      else if (method === 'session/set_model') console.log(JSON.stringify({ id, result: {} }));
      else if (method === 'session/prompt') {
        activeId = id;
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } }));
        if (!JSON.stringify(params.prompt).includes('/goal')) setTimeout(() => console.log(JSON.stringify({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 5 } } })), 300);
      } else if (method === 'session/cancel' && activeId !== undefined) {
        setTimeout(() => console.log(JSON.stringify({ id: activeId, result: { stopReason: 'cancelled', usage: { totalTokens: 10 } } })), 100);
      }
    });
  `;
  await writeFile(fakeAgy, agyScript, { mode: 0o700 });
  const binaryHash = createHash('sha256').update(agyScript).digest('hex');
  const otherModel = 'gemini/gemini-4-carbon';
  const makeRouter = (codexTurn = { status: 'completed' }) => {
    let codexGoal = null;
    const outputs = [];
    const sent = [];
    const router = geminiRouting({
      backend: { families: [{ model, ids: { low: 'neon-low' } }, { model: otherModel, ids: { low: 'carbon-low' } }],
        facts: { binary: fakeAgy, binaryHash, supportsGoal: true } },
      dir,
      ownerId: randomUUID(),
      send: message => { sent.push(message); if (message.method === "turn/started") outputs.shift()?.resolve(); },
      call: async (method, params) => {
        if (method === 'skills/list') return { data: [] };
        if (method === 'thread/turns/list') return { data: codexTurn.status === 'inProgress' ? [{ ...codexTurn }] : [] };
        if (method === 'thread/goal/get') return { goal: codexGoal };
        if (method === 'thread/goal/set') {
          codexGoal = { objective: params.objective ?? codexGoal?.objective, tokenBudget: null, status: params.status ?? 'paused',
            tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1700001000, updatedAt: 1700001000 };
          return { goal: codexGoal };
        }
        return {};
      },
    });
    const nextOutput = () => { const output = Promise.withResolvers(); outputs.push(output); return output.promise; };
    return { router, nextOutput, sent };
  };
  const open = async (router, id = randomUUID()) => {
    const rolloutPath = join(root, id + '.jsonl');
    await writeFile(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
    await router.opened('thread/start', { model }, { thread: { id, path: rolloutPath }, cwd: root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });
    return id;
  };

  // The TUI interrupts the goal turn and sends /goal resume before the turn finishes syncing.
  const first = makeRouter();
  t.after(() => first.router.close());
  const id = await open(first.router);
  let started = first.nextOutput();
  await first.router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: id, objective: 'Work', status: 'active' } });
  await started;
  const turnId = readState(dir, id).goalRun.turnId;
  await first.router.handle({ id: 2, method: 'turn/interrupt', params: { threadId: id, turnId } });
  started = first.nextOutput();
  await first.router.handle({ id: 3, method: 'thread/goal/set', params: { threadId: id, status: 'active' } });
  await started;

  // The TUI is frozen until it gets the reply, so the reply must arrive while Codex is still compacting.
  const compaction = { status: 'inProgress' };
  const second = makeRouter(compaction);
  t.after(() => second.router.close());
  const id2 = await open(second.router);
  started = second.nextOutput();
  await second.router.handle({ id: 4, method: 'thread/goal/set', params: { threadId: id2, objective: 'Work', status: 'active' } });
  assert.equal(second.sent.find(message => message.id === 4)?.result.goal.status, 'active');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.ok(!second.sent.some(message => message.method === 'turn/started'));
  // Another client that opens the thread must not cancel the waiting goal.
  await open(second.router, id2);
  compaction.status = 'completed';
  await started;
  assert.ok(readState(dir, id2).goalRun);

  // The reply must also arrive while a normal Gemini turn still runs.
  const third = makeRouter();
  t.after(() => third.router.close());
  const id3 = await open(third.router);
  started = third.nextOutput();
  await third.router.handle({ id: 5, method: 'turn/start', params: { threadId: id3, input: [{ type: 'text', text: 'hello' }] } });
  await started;
  started = third.nextOutput();
  await third.router.handle({ id: 6, method: 'thread/goal/set', params: { threadId: id3, objective: 'Work', status: 'active' } });
  assert.equal(third.sent.find(message => message.id === 6)?.result.goal.status, 'active');
  assert.ok(!third.sent.some(message => message.method === 'turn/completed'));
  await started;
  assert.ok(readState(dir, id3).goalRun);

  // Pausing, clearing or interrupting before the normal turn ends cancels the waiting goal.
  for (const cancel of ['pause', 'clear', 'interrupt']) {
    const waiting = makeRouter();
    t.after(() => waiting.router.close());
    const threadId = await open(waiting.router);
    await waiting.router.handle({ id: 7, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: 'hello' }] } });
    const activeTurnId = waiting.sent.find(message => message.id === 7).result.turn.id;
    await waiting.router.handle({ id: 8, method: 'thread/goal/set', params: { threadId, objective: 'Work', status: 'active' } });
    const request = cancel === 'pause' ? { method: 'thread/goal/set', params: { threadId, status: 'paused' } }
      : cancel === 'clear' ? { method: 'thread/goal/clear', params: { threadId } }
        : { method: 'turn/interrupt', params: { threadId, turnId: activeTurnId } };
    await waiting.router.handle({ id: 9, ...request });
    while (waiting.router.isBusy(threadId)) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(waiting.sent.filter(message => message.method === 'turn/started').length, 1, cancel);
  }

  // The same requests cancel a goal that waits for a Codex turn.
  for (const cancel of ['pause', 'clear', 'interrupt', 'switch model']) {
    const codexTurn = { status: 'inProgress' };
    const waiting = makeRouter(codexTurn);
    t.after(() => waiting.router.close());
    const threadId = await open(waiting.router);
    await waiting.router.handle({ id: 10, method: 'thread/goal/set', params: { threadId, objective: 'Work', status: 'active' } });
    const request = cancel === 'pause' ? { method: 'thread/goal/set', params: { threadId, status: 'paused' } }
      : cancel === 'clear' ? { method: 'thread/goal/clear', params: { threadId } }
        : cancel === 'interrupt' ? { method: 'turn/interrupt', params: { threadId, turnId: 'codex-turn' } }
          : { method: 'thread/settings/update', params: { threadId, model: otherModel } };
    await waiting.router.handle({ id: 11, ...request });
    codexTurn.status = 'completed';
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.ok(!waiting.sent.some(message => message.method === 'turn/started'), cancel);
  }
});

test('a message sent with turn/start just after a Gemini goal starts joins the goal turn', async t => {
  const goalOutput = Promise.withResolvers();
  const h = await createSteerHarness(t, {
    prefix: 'bridge-goal-turn-start-',
    supportsGoal: true,
    script: {
      onPrompt: `
        if (promptNum === 1) emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
        else {
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done <!-- GOAL_COMPLETE -->' } });
          activePromptId = null;
          send({ id: myId, result: { stopReason: 'end_turn', usage: { totalTokens: 60 } } });
        }
      `,
    },
    onSend: message => {
      if (message.method === 'item/agentMessage/delta') goalOutput.resolve();
    },
  });
  await h.router.handle({ id: 1, method: 'thread/goal/set', params: { threadId: h.id, objective: 'Work', status: 'active' } });
  await goalOutput.promise;

  const input = [{ type: 'text', text: 'queued message' }];
  await assert.rejects(
    h.router.handle({ id: 2, method: 'turn/start', params: { threadId: h.id, cwd: join(h.root, 'other'), input } }),
    /already active/,
  );
  await h.router.handle({ id: 3, method: 'turn/start', params: { threadId: h.id, clientUserMessageId: 'queued', input } });
  assert.equal(h.events.find(event => event.id === 3).result.turn.id, h.turnId);
  await h.completed;

  const prompts = (await h.readLog()).filter(entry => entry.method === 'session/prompt');
  assert.deepEqual(prompts[1].params.prompt, input);
  assert.ok(h.events.some(event => event.method === 'item/completed' && event.params.item.clientId === 'queued'));
  assert.equal(h.events.filter(event => event.method === 'turn/started').length, 1);
});
