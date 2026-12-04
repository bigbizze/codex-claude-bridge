import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { socketClient } from './test-support/codex-client.mjs';

test('two clients share a loaded native thread when Gemini is disabled', {
  skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 45000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-shared-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex');
  await mkdir(home);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }));
  const socket = join(dir, 'bridge.sock');
  const service = spawn(process.execPath, [new URL('./launch.mjs', import.meta.url).pathname, '--serve', socket], {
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
  const first = await socketClient(socket);
  t.after(() => first.close());
  const second = await socketClient(socket, '/rpc');
  t.after(() => second.close());
  await Promise.all([first.initialize(), second.initialize()]);
  const { thread } = await first.call('thread/start', { cwd: dir });
  await first.call('thread/inject_items', { threadId: thread.id, items: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Shared service fixture' }] },
  ] });
  await second.call('thread/resume', { threadId: thread.id });
  await first.call('thread/settings/update', { threadId: thread.id, model: 'openai/gpt-6.2-astra' });
  const read = () => second.call('thread/resume', { threadId: thread.id });
  assert.equal((await read()).model, 'openai/gpt-6.2-astra');
  await first.close();
  await second.call('thread/settings/update', { threadId: thread.id, model: 'anthropic/claude-opus-5-5' });
  assert.equal((await read()).model, 'anthropic/claude-opus-5-5');
});
