import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

test('launcher lets the foreground child finish after SIGINT and a lease protocol error', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-interrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'bridge.sock');
  const server = createServer();
  const clients = new WebSocketServer({ server });
  let lease;
  clients.on('connection', ws => {
    lease = ws;
    ws.once('message', () => ws.send(JSON.stringify({ socket })));
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    clients.close();
    for (const client of clients.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  const prefix = join(dir, 'first');
  await mkdir(join(prefix, 'codex'), { recursive: true });
  await writeFile(join(dir, 'codex'), '#!' + process.execPath + '\n' +
    "process.on('SIGINT', () => { console.log('interrupted'); process.stdin.once('data', () => process.exit(42)); });\n" +
    "process.stdin.resume(); console.log('ready');\n", { mode: 0o700 });
  const env = { ...process.env, PATH: prefix + ':' + dir, CODEX_BRIDGE_SOCKET: socket };
  delete env.CODEX_BRIDGE_STOCK_CODEX;
  const launcher = spawn(process.execPath, [new URL('./bin/codex.mjs', import.meta.url).pathname],
    { detached: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(launcher, 'exit');
  t.after(() => {
    if (launcher.exitCode === null && !launcher.signalCode) process.kill(-launcher.pid, 'SIGKILL');
  });
  assert.equal(String((await once(launcher.stdout, 'data'))[0]).trim(), 'ready');
  const interrupted = once(launcher.stdout, 'data');
  process.kill(-launcher.pid, 'SIGINT');
  assert.equal(String((await interrupted)[0]).trim(), 'interrupted');
  assert.equal(lease.readyState, lease.OPEN);
  const lost = once(lease, 'close');
  lease.send(Buffer.from([0xff]), { binary: false });
  await lost;
  launcher.stdin.end('finish');
  assert.deepEqual(await exit, [42, null]);
});

test('launcher renews a dropped lease at the same path and stops renewing when Codex exits', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-renew-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'bridge.sock');
  const server = createServer();
  const clients = new WebSocketServer({ server });
  const requests = [];
  let wrongClosed = false;
  clients.on('connection', ws => ws.once('message', data => {
    requests.push(JSON.parse(data).lease);
    // Drop the first lease, as a service restart does. Then offer a different path, which the
    // running TUI cannot use, so the launcher must close it and ask again.
    const wrong = requests.length === 2;
    ws.send(JSON.stringify({ socket: join(dir, wrong ? 'other' : 'lease') }));
    if (requests.length === 1) setTimeout(() => ws.terminate(), 50);
    if (wrong) ws.once('close', () => { wrongClosed = true; });
  }));
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    clients.close();
    for (const client of clients.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  await writeFile(join(dir, 'codex'), '#!' + process.execPath + '\nprocess.stdin.once("data", () => process.exit(7)); console.log("ready");\n', { mode: 0o700 });
  const env = { ...process.env, PATH: dir, CODEX_BRIDGE_SOCKET: socket };
  delete env.CODEX_BRIDGE_STOCK_CODEX;
  const launcher = spawn(process.execPath, [new URL('./bin/codex.mjs', import.meta.url).pathname], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => launcher.kill('SIGKILL'));
  await once(launcher.stdout, 'data');
  while (requests.length < 3) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(new Set(requests).size, 1);
  assert.ok(wrongClosed);
  // With the service gone, the launcher retries every second. Exit must cancel the wait.
  for (const client of clients.clients) client.terminate();
  await new Promise(resolve => server.close(resolve));
  const started = Date.now();
  launcher.stdin.end('quit');
  assert.deepEqual(await once(launcher, 'exit'), [7, null]);
  assert.ok(Date.now() - started < 900);
});

test('launch policy takes MCP enable switches and refuses other MCP keys', async () => {
  const { launchPolicy, mcpConfig } = await import('./session/launch-policy.mjs');
  assert.deepEqual(mcpConfig(launchPolicy(['-c', 'mcp_servers.fixture.enabled=true']).policy.mcp), { 'mcp_servers.fixture.enabled': true });
  assert.throws(() => launchPolicy(['-c', 'mcp_servers.fixture.enabled=yes']), /true or false/);
  assert.throws(() => launchPolicy(['-c', 'mcp_servers.fixture.command=x']), /shared service/);
});
