import test from 'node:test';
import assert from 'node:assert/strict';
import { once, on } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBridge, createCodec, catalog } from './proxy/bridge.mjs';
import { testClient } from './test-support/codex-client.mjs';

test('registered adapter recovers opaque state on the correct tool call after cold resume', {
  skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 45000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'registered-provider-'));
  const codec = createCodec(randomBytes(32));
  const fixture = 'fixture/local';
  const claude = { provider: 'anthropic', id: 'claude-test', api: 'anthropic-messages', input: ['text'], reasoning: true, contextWindow: 1000000 };
  const native = [], foreign = [];
  const opaque = 'fixture-secret-' + randomBytes(12).toString('hex');
  const adapter = { provider: 'fixture', resolve: slug => slug === fixture ? fixture : null,
    catalog: () => ({ models: [{ ...catalog([claude]).models[0], slug: fixture, display_name: fixture }] }),
    run({ request, history, response, responseId, record }) {
      native.push(history);
      const output = native.length === 1 ? ['one','two'].map((name, i) => ({
        type: 'function_call', id: 'fc_' + name, call_id: 'call_' + name, name: 'exec_command', namespace: 'functions',
        arguments: JSON.stringify({ cmd: 'echo ' + name + ' >> calls.txt' }), status: 'completed' })) :
        [{ type: 'message', role: 'assistant', id: 'msg_reply_' + native.length, status: 'completed',
          content: [{ type: 'output_text', text: 'done', annotations: [] }] }];
      const base = { id: responseId, object: 'response', model: request.model, output, usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = event => response.write('data: ' + JSON.stringify(event) + '\n\n');
      emit({ type: 'response.created', response: { ...base, status: 'in_progress', output: [] } });
      for (const [index, item] of output.entries()) {
        record(item, item.call_id === 'call_two' ? { continuation: opaque } : undefined);
        emit({ type: 'response.output_item.added', item, output_index: index });
        emit({ type: 'response.output_item.done', item, output_index: index });
      }
      emit({ type: 'response.completed', response: { ...base, status: 'completed' } });
      response.end();
    } };
  const bridge = createBridge({ token: 'local', codec, adapters: [adapter], ledgerDir: join(dir, 'threads'), codexHome: dir,
    registry: { getAvailable: () => [claude], async *streamSimple(_model, context) {
      foreign.push(context);
      yield { type: 'done', reason: 'stop', message: { content: [{ type: 'text', text: 'received' }],
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11 } } };
    } } });
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  const env = { ...process.env, CODEX_HOME: dir, CODEX_PI_BRIDGE_TOKEN: 'local', CODEX_PI_STATE_KEY_FILE: join(dir, 'key') };
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fake' }), { mode: 0o600 });
  const modelFile = join(dir, 'models.json');
  writeFileSync(modelFile, JSON.stringify(bridge.models()));
  const args = ['--no-daemon','-c','model_provider="fixture"','-c','model_providers.fixture.name="Local fixture"',
    '-c','model_providers.fixture.base_url="http://127.0.0.1:' + bridge.server.address().port + '/v1"',
    '-c','model_providers.fixture.wire_api="responses"','-c','model_providers.fixture.supports_websockets=false',
    '-c','model_providers.fixture.env_http_headers={"x-codex-bridge-token"="CODEX_PI_BRIDGE_TOKEN"}',
    '-c','model_catalog_json=' + JSON.stringify(modelFile),'-c','model=' + JSON.stringify(fixture),
    '-c','web_search="disabled"','-c','approval_policy="never"','-c','sandbox_mode="workspace-write"'];
  let client = await testClient(args, { cwd: dir, env });
  t.after(async () => { await client.close(); bridge.close(); rmSync(dir, { recursive: true, force: true }); });
  await client.initialize();
  const { thread } = await client.call('thread/start', { cwd: dir });
  async function turn(model) {
    const lines = on(client.lines, 'line', { signal: AbortSignal.timeout(20000) });
    try {
      await client.call('turn/start', { threadId: thread.id, model, input: [{ type: 'text', text: 'Run the fixture.' }] });
      for await (const [line] of lines) {
        const m = JSON.parse(line);
        if (m.method === 'turn/completed') { assert.equal(m.params.turn.status, 'completed', JSON.stringify(m.params.turn.error)); return; }
      }
    } finally { await lines.return(); }
  }
  await turn(fixture);
  await client.close();
  client = await testClient(args, { cwd: dir, env });
  await client.initialize(); await client.call('thread/resume', { threadId: thread.id });
  await turn('anthropic/claude-test'); await turn(fixture);
  const received = native.at(-1).entries.filter(e => e.kind === 'tool_call');
  assert.deepEqual(received.map(e => [e.callId,e.continuation]), [['call_one',undefined],['call_two',opaque]]);
  assert.deepEqual(native.at(-1).entries.filter(e => e.kind === 'tool_result').map(e => e.callId).sort(), ['call_one','call_two']);
  assert.equal(foreign.length, 1);
  assert.ok(!JSON.stringify(foreign).includes(opaque));
  assert.match(JSON.stringify(foreign), /call_two/);
  assert.deepEqual(readFileSync(join(dir,'calls.txt'),'utf8').trim().split('\n').sort(), ['one','two']);
  assert.ok(!readFileSync(thread.path,'utf8').includes(opaque));
});
