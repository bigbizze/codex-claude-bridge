import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('launcher starts real Pi and Codex with the combined model catalog', { skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 45000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-launch-integration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const codexHome = join(dir, 'codex');
  await mkdir(codexHome);
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'test-openai-key' }), { mode: 0o600 });
  const { stdout } = await promisify(execFile)(process.execPath, [new URL('./launch.mjs', import.meta.url).pathname, '--check'], {
    cwd: dir, timeout: 40000, env: { ...process.env, CODEX_HOME: codexHome, PI_CODING_AGENT_DIR: join(dir, 'pi'),
      XDG_STATE_HOME: join(dir, 'state'), ANTHROPIC_API_KEY: 'test-anthropic-key', OPENAI_API_KEY: 'test-openai-key' },
  });
  assert.match(stdout, /Ready: anthropic\//);
  assert.match(stdout, /[1-9]\d* OpenAI models/);
});

test('direct launch preserves model flags and literal prompts', { skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-direct-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const endpoint = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'fixture received model request' } }));
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const defaultModel = 'anthropic/claude-opus-5-5';
  const selected = 'openai/gpt-6.2-astra';
  const env = { ...process.env, CODEX_HOME: dir, XDG_STATE_HOME: join(dir, 'state'), PI_CODING_AGENT_DIR: join(dir, 'pi'),
    CODEX_BRIDGE_GEMINI: '0', CODEX_BRIDGE_STATUS: '0', CODEX_CLAUDE_MODEL: defaultModel,
    ANTHROPIC_API_KEY: 'test-anthropic-key', OPENAI_API_KEY: 'test-openai-key' };
  for (const [flags, expected, prompt] of [
    [[], defaultModel, 'hello'],
    [[], defaultModel, '-m'],
    [['-m', selected], selected, 'hello'],
    [['--model', selected], selected, 'hello'],
    [['--model=' + selected], selected, 'hello'],
    [['-m' + selected], selected, 'hello'],
    [['-m=' + selected], selected, 'hello'],
  ]) {
    requests.length = 0;
    const run = promisify(execFile)(process.execPath, [
      new URL('./launch.mjs', import.meta.url).pathname,
      '-c', 'model_providers.pi_claude.base_url="http://127.0.0.1:' + endpoint.address().port + '/v1"',
      ...flags, 'exec', '--ephemeral', '--skip-git-repo-check', '--', prompt,
    ], { cwd: dir, env, timeout: 15000 });
    run.child.stdin.end();
    await assert.rejects(run, error => error.stderr.includes('fixture received model request'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, expected);
    assert.ok(requests[0].input.some(item => item.role === 'user' && item.content.some(part => part.text === prompt)));
  }
});
