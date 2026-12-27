import WebSocket from 'ws';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, on } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { launchPolicy } from './session/launch-policy.mjs';
import { acquireWriter } from './session/writer.mjs';
import { updateThreadState } from './session/sync.mjs';
import { listenSharedService } from './session/shared-service.mjs';
import { platform } from './session/platform.mjs';
import { testClient, socketClient } from './test-support/codex-client.mjs';

test('two clients share a loaded native thread when Gemini is disabled', {
  skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 45000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-shared-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex');
  await mkdir(home);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }));
  const socket = join(dir, 'bridge.sock');
  const service = spawn(process.execPath, [new URL('./launch.mjs', import.meta.url).pathname, '--serve', socket, '--yolo'], {
    cwd: dir, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, CODEX_HOME: home, XDG_STATE_HOME: join(dir, 'state'), CODEX_BRIDGE_GEMINI: '0',
      PI_CODING_AGENT_DIR: join(dir, 'pi'), ANTHROPIC_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture' },
  });
  const closed = once(service, 'close');
  t.after(async () => { service.kill(); await closed; });
  const lines = createInterface({ input: service.stderr });
  let ready = false, log = '';
  for await (const line of lines) {
    log += line + '\n';
    if (line === 'Shared app-server listening on ' + socket) { ready = true; break; }
  }
  assert.ok(ready, log);
  const launchDir = join(await realpath(dir), 'launch');
  await mkdir(launchDir);
  const newDir = join(await realpath(dir), 'new');
  await mkdir(newDir);
  await writeFile(join(home, 'config.toml'), `[projects.${JSON.stringify(launchDir)}]\ntrust_level = "trusted"\n`);
  async function launcher(args) {
    const lease = new WebSocket('ws+unix://' + socket + ':/launch');
    t.after(() => lease.close());
    await once(lease, 'open');
    const leased = once(lease, 'message');
    lease.send(JSON.stringify({ lease: randomBytes(8).toString('base64url'), cwd: launchDir, ...launchPolicy(args).policy }));
    const client = await socketClient(JSON.parse((await leased)[0]).socket);
    t.after(() => client.close());
    await client.initialize();
    return client;
  }
  const unasked = new WebSocket('ws+unix://' + socket + ':/launch');
  await once(unasked, 'open');
  unasked.send(JSON.stringify({ lease: randomBytes(8).toString('base64url'), cwd: newDir }));
  const grant = JSON.parse((await once(unasked, 'message'))[0]);
  assert.equal(grant.askTrust, true);
  const unaskedClient = await socketClient(grant.socket);
  await unaskedClient.initialize();
  assert.notEqual((await unaskedClient.call('thread/start', {})).cwd, newDir);
  assert.ok(!(await readFile(join(home, 'config.toml'), 'utf8')).includes(newDir));
  await unaskedClient.close();
  unasked.close();
  const plain = await launcher([]);
  const defaults = await plain.call('thread/start', { sandbox: 'workspace-write' });
  assert.equal(defaults.cwd, launchDir);
  assert.equal(defaults.sandbox.type, 'dangerFullAccess');
  assert.equal(defaults.approvalPolicy, 'never');
  const first = await launcher(['-csandbox_mode="read-only"', '--config=approval_policy=on-request']);
  const second = await socketClient(socket, '/rpc');
  t.after(() => second.close());
  await second.initialize();
  const restricted = result => {
    assert.equal(result.sandbox.type, 'readOnly');
    assert.equal(result.approvalPolicy, 'on-request');
    return result.thread;
  };
  restricted(await first.call('thread/start', { cwd: dir }));
  const thread = restricted(await first.call('thread/start', { cwd: dir }));
  await first.call('thread/inject_items', { threadId: thread.id, items: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Shared service fixture' }] },
  ] });
  restricted(await first.call('thread/fork', { threadId: thread.id, ephemeral: true, excludeTurns: true, experimentalPredictionMode: true }));
  const fork = restricted(await first.call('thread/fork', { threadId: thread.id, cwd: dir }));
  // Even with an empty model catalog, selection should reach the model check on the fork.
  await assert.rejects(first.call('thread/settings/update', { threadId: fork.id, model: 'gemini/missing' }), /model is unavailable/);
  await assert.rejects(second.call('thread/resume', { threadId: fork.id, path: thread.path, sandbox: 'danger-full-access' }), /does not match/);
  restricted(await second.call('thread/resume', { threadId: fork.id, path: fork.path }));
  const reviewer = await launcher(['--approve-for-me', '-csandbox_mode=danger-full-access', '-capproval_policy=never']);
  const reviewed = await reviewer.call('thread/start', { cwd: dir });
  assert.equal(reviewed.approvalsReviewer, 'auto_review');
  assert.equal(reviewed.sandbox.type, 'workspaceWrite');
  assert.equal(reviewed.approvalPolicy, 'on-request');
  restricted(await second.call('thread/resume', { threadId: thread.id }));
  await first.call('thread/settings/update', { threadId: thread.id, model: 'openai/gpt-6.2-astra' });
  const read = () => second.call('thread/resume', { threadId: thread.id });
  assert.equal((await read()).model, 'openai/gpt-6.2-astra');
  await first.close();
  await second.call('thread/settings/update', { threadId: thread.id, model: 'anthropic/claude-opus-5-5' });
  assert.equal((await read()).model, 'anthropic/claude-opus-5-5');
  const dirLedger = join(dir, 'state', 'codex-claude-bridge', 'threads');
  // Neither open client is attached to this ID when recovery starts.
  await reviewer.call('thread/name/set', { threadId: reviewed.thread.id, name: 'Recovery fixture' });
  await reviewer.call('thread/unsubscribe', { threadId: reviewed.thread.id });
  updateThreadState(dirLedger, reviewed.thread.id, { segments: [{ pendingSync: {} }] });
  await assert.rejects(second.call('thread/resume', { threadId: reviewed.thread.id }));
  const release = acquireWriter(dirLedger, reviewed.thread.id);
  release();
});

test('a launch switches a configured MCP server for the threads it opens', {
  skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 45000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-mcp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex');
  await mkdir(home);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }));
  const server = `require('readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0' } }
      : method === 'tools/list' ? { tools: [] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  });`;
  await writeFile(join(home, 'config.toml'), `[mcp_servers.fixture]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ["-e", ${JSON.stringify(server)}]\nenabled = false\n`);
  const socket = join(dir, 'bridge.sock');
  async function serve() {
    const service = spawn(process.execPath, [new URL('./launch.mjs', import.meta.url).pathname, '--serve', socket, '--yolo'], {
      cwd: dir, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, CODEX_HOME: home, XDG_STATE_HOME: join(dir, 'state'), CODEX_BRIDGE_GEMINI: '0',
        PI_CODING_AGENT_DIR: join(dir, 'pi'), ANTHROPIC_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture' },
    });
    const closed = once(service, 'close');
    const stop = async () => { service.kill(); await closed; };
    t.after(stop);
    let ready = false, log = '';
    for await (const line of createInterface({ input: service.stderr })) {
      log += line + '\n';
      if (line === 'Shared app-server listening on ' + socket) { ready = true; break; }
    }
    assert.ok(ready, log);
    return stop;
  }
  const stopService = await serve();
  async function launcher(args) {
    const lease = new WebSocket('ws+unix://' + socket + ':/launch');
    t.after(() => lease.close());
    await once(lease, 'open');
    const leased = once(lease, 'message');
    lease.send(JSON.stringify({ lease: randomBytes(8).toString('base64url'), ...launchPolicy(args).policy }));
    const client = await socketClient(JSON.parse((await leased)[0]).socket);
    t.after(() => client.close());
    await client.initialize();
    return client;
  }
  const status = async (client, threadId) => (await client.call('mcpServerStatus/list',
    { threadId, serverName: 'fixture', detail: 'toolsAndAuthOnly' })).data[0].runtimeStatus;
  const on = ['-c', 'mcp_servers.fixture.enabled=true'];
  const plain = await launcher([]);
  const { thread } = await plain.call('thread/start', { cwd: dir });
  await plain.call('thread/inject_items', { threadId: thread.id, items: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'MCP fixture' }] },
  ] });
  assert.equal(await status(plain, thread.id), 'disabled');
  const enabled = await launcher(on);
  await assert.rejects(enabled.call('thread/resume', { threadId: thread.id }), /fixture is still disabled.*Close the other session/);
  await plain.close();
  await enabled.call('thread/resume', { threadId: thread.id });
  assert.notEqual(await status(enabled, thread.id), 'disabled');
  const started = await enabled.call('thread/start', { cwd: dir });
  assert.notEqual(await status(enabled, started.thread.id), 'disabled');
  // After a restart, a client without a launch (codex-phone) loads the thread first. It keeps the MCP switch.
  await stopService();
  await serve();
  const background = await socketClient(socket);
  t.after(() => background.close());
  await background.initialize();
  await background.call('thread/resume', { threadId: thread.id, excludeTurns: true });
  assert.notEqual(await status(background, thread.id), 'disabled');
  await launcher(on).then(client => client.call('thread/resume', { threadId: thread.id }));
});

test('a late subscriber can approve one command after the initiating client disconnects', {
  skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 45000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shared-approval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const endpoint = createServer(async (req, res) => {
    for await (const _ of req) {}
    const item = ++calls === 1 ? { id: 'fc_approve', type: 'function_call', call_id: 'call_approve',
      name: 'exec_command', namespace: 'functions', arguments: JSON.stringify({ cmd: 'echo approved >> approved.txt',
        sandbox_permissions: 'require_escalated', justification: 'Write the fixture file?' }) } :
      { id: 'msg_done', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] };
    const response = { id: 'resp_' + calls, model: 'gpt-6.2-astra', output: [item], status: 'completed' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      { type: 'response.output_item.added', item }, { type: 'response.output_item.done', item },
      { type: 'response.completed', response }]) res.write('data: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => endpoint.close());
  const args = ['--no-daemon', '-c', 'model_provider="fixture"', '-c', 'model_providers.fixture.name="Fixture"',
    '-c', 'model_providers.fixture.wire_api="responses"', '-c', 'model_providers.fixture.supports_websockets=false',
    '-c', 'model_providers.fixture.base_url="http://127.0.0.1:' + endpoint.address().port + '/v1"'];
  const second = await testClient(args, { cwd: dir, env: { ...process.env, CODEX_HOME: dir, OPENAI_API_KEY: 'fixture',
    CODEX_BRIDGE_SHARED_TEST: '1', CODEX_PI_STATE_KEY_FILE: join(dir, 'key') } });
  t.after(() => second.close());
  const first = await socketClient(join(dir, 'shared.sock'));
  t.after(() => first.close());
  await Promise.all([first.initialize(), second.initialize()]);
  const { thread } = await first.call('thread/start', { cwd: dir, approvalPolicy: 'on-request', sandbox: 'read-only' });
  async function next(events, method) {
    for await (const [line] of events) {
      const message = JSON.parse(line);
      if (message.method === method) return message;
    }
  }
  const approval = 'item/commandExecution/requestApproval';
  const events = client => on(client.lines, 'line', { signal: AbortSignal.timeout(15000) });
  const original = next(events(first), approval);
  await first.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Write the fixture.' }] });
  const request = await original;
  const replay = next(events(second), approval);
  await second.call('thread/resume', { threadId: thread.id });
  const pending = await replay;
  assert.equal(request.params.itemId, pending.params.itemId);
  await first.close();
  const resolved = next(events(second), 'serverRequest/resolved');
  const completed = next(events(second), 'turn/completed');
  second.answer(pending.id, { decision: 'accept' });
  assert.equal((await resolved).params.requestId, pending.id);
  assert.equal((await completed).params.turn.status, 'completed');
  assert.equal(await readFile(join(dir, 'approved.txt'), 'utf8'), 'approved\n');
});

test('an invalid lease closes cleanly and service shutdown closes active leases', async t => {
  // macOS tmpdir() is under the /var symlink, and the service reports the resolved path.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-leases-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.sock');
  const stop = await listenSharedService(path, join(dir, 'native.sock'));
  const url = 'ws+unix://' + path + ':/launch';
  const invalid = new WebSocket(url);
  await once(invalid, 'open');
  const rejected = once(invalid, 'close');
  invalid.send('文'.repeat(100));
  assert.equal((await rejected)[0], 1008);
  const lease = new WebSocket(url);
  await once(lease, 'open');
  const granted = once(lease, 'message');
  lease.send(JSON.stringify({ lease: 'fixture-001' }));
  const leasedPath = JSON.parse((await granted)[0]).socket;
  assert.equal(leasedPath, join(dir, 'fixture-001'));
  const closed = once(lease, 'close');
  await stop();
  await closed;
  await assert.rejects(once(new WebSocket(url), 'open'), /ENOENT|ECONNREFUSED/);
});

test('a restart removes a killed service socket, a second service cannot take the directory, and a failed lease bind is survivable', async t => {
  // macOS tmpdir() is under the /var symlink, and the service measures the resolved path.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-restart-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.sock');
  // Another process holds the lock until it is SIGKILLed. That leaves its socket file
  // and the SQLite journal behind, and the kernel releases the lock.
  const module = new URL('./session/shared-service.mjs', import.meta.url).href;
  const killed = spawn(process.execPath, ['--input-type=module', '-e',
    `import { listenSharedService } from ${JSON.stringify(module)};
     await listenSharedService(process.argv[1], process.argv[2]); console.log('up');`,
    path, join(dir, 'native.sock')]);
  await once(killed.stdout, 'data');
  await assert.rejects(listenSharedService(path, join(dir, 'native.sock')), /Another bridge service/);
  killed.kill('SIGKILL');
  await once(killed, 'exit');
  const stop = await listenSharedService(path, join(dir, 'native.sock'));
  t.after(stop);
  await assert.rejects(listenSharedService(path, join(dir, 'native.sock')), /Another bridge service/);
  const url = 'ws+unix://' + path + ':/launch';
  async function lease(id) {
    const client = new WebSocket(url);
    await once(client, 'open');
    const reply = Promise.race([once(client, 'message').then(([data]) => JSON.parse(data).socket), once(client, 'close').then(([code]) => code)]);
    client.send(JSON.stringify({ lease: id }));
    return reply;
  }
  await writeFile(join(dir, 'fixture-002'), 'not a socket');
  assert.equal(await lease('fixture-002'), 1008);
  // A real bind error: a lease socket path longer than the Unix socket limit.
  // 'a.sock' fits within the socket path limit and an 11-character lease ID does not.
  const deep = join(dir, 'd'.repeat(platform.socketPathMax - dir.length - 1 - 1 - 'a.sock'.length));
  await mkdir(deep, { mode: 0o700 });
  const stopDeep = await listenSharedService(join(deep, 'a.sock'), join(dir, 'native.sock'));
  t.after(stopDeep);
  const deepLease = new WebSocket('ws+unix://' + join(deep, 'a.sock') + ':/launch');
  await once(deepLease, 'open');
  const refused = once(deepLease, 'close');
  deepLease.send(JSON.stringify({ lease: 'fixture-004' }));
  assert.equal((await refused)[0], 1008);
  assert.equal(await lease('fixture-003'), join(dir, 'fixture-003'));
});

test('shared policy rejects unresolved profiles while stock commands retain their own configuration', () => {
  assert.throws(() => launchPolicy(['-prestricted', 'resume']), /profile/);
  assert.throws(() => launchPolicy(['--config', 'permissions.tool=true']), /shared service/);
  assert.deepEqual(launchPolicy(['-p', 'restricted', 'exec']), { stock: true });
  assert.deepEqual(launchPolicy(['--', '--approve-for-me']).policy, {});
});

test('dedicated permission flags take precedence over config in either argument order', () => {
  const cases = [
    [['-s', 'read-only'], ['-c', 'sandbox_mode=danger-full-access'], { sandbox: 'read-only' }],
    [['-a', 'on-request'], ['--config=approval_policy=never'], { approval: 'on-request' }],
    [['--approve-for-me'], ['-csandbox_mode=danger-full-access', '-capproval_policy=never'],
      { sandbox: 'workspace-write', approval: 'on-request', reviewer: 'auto_review' }],
    [['--yolo'], ['-s', 'read-only'], { sandbox: 'danger-full-access', approval: 'never' }],
  ];
  for (const [first, second, expected] of cases) {
    assert.deepEqual(launchPolicy([...first, ...second]).policy, expected);
    assert.deepEqual(launchPolicy([...second, ...first]).policy, expected);
  }
  for (const args of [['--approve-for-me', '-sread-only'], ['--approve-for-me', '-anever'],
    ['--yolo', '--approve-for-me'], ['--yolo', '-aon-request'], ['-sread-only', '-sdanger-full-access']]) {
    assert.throws(() => launchPolicy(args), /cannot be combined|Repeated/);
  }
});
