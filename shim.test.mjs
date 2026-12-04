import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, on } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { listenShim } from './session/shim.mjs';
import { shimLaunch } from './session/router.mjs';

test('launcher preserves backend approval policy and never attaches a noninteractive command', () => {
  const args = ['-a', 'on-request', '-s', 'read-only', '-m', 'openai/test'];
  const launch = shimLaunch([...args, 'resume', '--last'], true, true, 'anthropic/test');
  assert.deepEqual(launch.backend, ['-c', 'model="openai/test"', '-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="read-only"']);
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
