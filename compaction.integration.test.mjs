import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { testClient } from './test-support/codex-client.mjs';
import { captureHistory } from './session/capture.mjs';
import { createBridge, createCodec, catalog } from './proxy/bridge.mjs';
import { mergeCatalogs } from './proxy/model-catalog.mjs';
import { createSelectedModelReader } from './proxy/compaction.mjs';
import { syncGeminiTurn, pendingSegment, recoverSync } from './session/sync.mjs';
import { readLedger } from './session/ledger.mjs';

test('real Codex resumes an oversized Claude thread, recovers compaction 429 on GPT, then answers on GPT',
  { skip: process.env.CODEX_ROUTING_INTEGRATION !== '1', timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-compaction-integration-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'test-openai-key' }), { mode: 0o600 });
    const env = { ...process.env, CODEX_HOME: dir, CODEX_PI_BRIDGE_TOKEN: 'local-token', CODEX_PI_STATE_KEY_FILE: join(dir, 'key') };
    const native = JSON.parse(execFileSync('codex', ['debug', 'models', '--bundled'], { env, encoding: 'utf8' }));
    const openaiModel = (Array.isArray(native) ? native : native.models).find(entry => entry.slug === 'gpt-6-astra');
    assert.ok(openaiModel);
    const model = { provider: 'anthropic', id: 'claude-test', api: 'anthropic-messages', contextWindow: 1000000, input: ['text'], reasoning: true };
    const modelId = 'anthropic/claude-test';
    const claudeRequests = [];
    const openaiRequests = [];
    const selections = [];
    const reader = createSelectedModelReader(dir);
    const bridge = createBridge({ token: 'local-token', codec: createCodec(randomBytes(32)),
      selectedModel: async identity => { const selected = await reader(identity); selections.push({ identity, selected }); return selected; },
      registry: { getAvailable: () => [model], async *streamSimple(_model, context) {
        claudeRequests.push(context);
        if (claudeRequests.length > 1) {
          yield { type: 'error', error: { errorMessage: '429 rate_limit_error: Anthropic quota exhausted' } };
          return;
        }
        yield { type: 'done', reason: 'stop', message: { content: [{ type: 'text', text: 'Remembered BLUEBIRD-42.' }],
          usage: { input: 300000, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 300005 } } };
      } },
      openai: { catalog: { models: [openaiModel] }, fetchImpl: async (_url, options) => {
        const request = JSON.parse(options.body);
        openaiRequests.push(request);
        const item = { type: 'message', id: `msg_${openaiRequests.length}`, role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'BLUEBIRD-42 and GEMINI-TOOL-63 preserved on GPT.', annotations: [] }] };
        const response = { id: `resp_${openaiRequests.length}`, object: 'response', model: request.model, status: 'completed', output: [item],
          usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } };
        const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item }, { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response }];
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      } },
    });
    const endpoints = [];
    bridge.server.on('request', req => { if (req.method === 'POST') endpoints.push(req.url); });
    bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
    t.after(() => bridge.close());
    const catalogFile = join(dir, 'models.json');
    await writeFile(catalogFile, JSON.stringify(mergeCatalogs(catalog([model]), { models: [openaiModel] })));
    const args = ['--no-daemon', '-c', 'model_provider="pi_claude"', '-c', 'model_providers.pi_claude.name="Pi Claude"',
      '-c', `model_providers.pi_claude.base_url="http://127.0.0.1:${bridge.server.address().port}/v1"`,
      '-c', 'model_providers.pi_claude.wire_api="responses"', '-c', 'model_providers.pi_claude.requires_openai_auth=true',
      '-c', 'model_providers.pi_claude.supports_websockets=false',
      '-c', 'model_providers.pi_claude.env_http_headers={"x-codex-bridge-token"="CODEX_PI_BRIDGE_TOKEN"}',
      '-c', `model_catalog_json=${JSON.stringify(catalogFile)}`, '-c', `model=${JSON.stringify(modelId)}`,
      '-c', 'web_search="disabled"', '-c', 'model_auto_compact_token_limit=500000',
      '-c', 'model_auto_compact_token_limit_scope="total"', '-c', 'cli_auth_credentials_store="file"'];
    const routed = env.CODEX_BRIDGE_GEMINI === '1' || env.CODEX_BRIDGE_SHARED_TEST === '1';
    // Start on the owning stdio connection. Resume through the selected launch path.
    let client = await testClient(args, { env: { ...env, CODEX_BRIDGE_GEMINI: '0', CODEX_BRIDGE_SHARED_TEST: '0' }, cwd: dir });
    t.after(() => client.close());
    await client.initialize();
    const source = (await client.call('thread/start', { cwd: dir, historyMode: 'paginated' })).thread;
    const runTurn = async model => {
      let timer;
      let onLine;
      const completed = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Compaction turn timed out')), 20000);
        onLine = line => { const message = JSON.parse(line); if (message.method === 'turn/completed') resolve(message.params.turn); };
        client.lines.on('line', onLine);
      });
      try {
        await client.call('turn/start', { threadId: source.id, model, input: [{ type: 'text', text: 'Remember BLUEBIRD-42. Reply briefly without tools.' }] });
        const turn = await completed;
        assert.equal(turn.status, 'completed', JSON.stringify({ error: turn.error, selections }));
        return turn.id;
      } finally { clearTimeout(timer); client.lines.off('line', onLine); }
    };
    const first = await runTurn(modelId);
    const capture = expectedTurnId => captureHistory({ threadId: source.id, expectedTurnId, call: client.call.bind(client),
      url: 'http://127.0.0.1:' + bridge.server.address().port, token: 'local-token' });
    assert.match(JSON.stringify((await capture(first)).entries), /BLUEBIRD-42/);
    assert.equal(claudeRequests.length, 1);
    const stateDir = join(dir, 'threads');
    const ctx = { dir: stateDir, threadId: source.id, path: source.path, ownerId: randomUUID(),
      call: async (method, params) => {
        await client.call(method, params);
        throw new Error('simulated lost reply');
      } };
    const geminiTurn = { turnId: randomUUID(), agyConversationId: randomUUID(), importedStepCount: 2, model: 'gemini-fixture' };
    geminiTurn.afterCodexTurnId = first;
    geminiTurn.turn = { id: geminiTurn.turnId, status: 'completed', startedAt: 1, completedAt: 2, error: null,
      items: [{ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Read the Gemini fixture.', text_elements: [] }] },
        { type: 'agentMessage', id: 'a', text: 'Gemini display reply', phase: 'final_answer' }] };
    await assert.rejects(syncGeminiTurn(ctx, geminiTurn, async (_id, { fromStep }) => {
      assert.equal(fromStep, 2);
      return { scope: 'request', version: 1, source: { format: 'agy-steps', value: [{ idx: 2 }, { idx: 3 }, { idx: 4 }] },
        entries: [
          { kind: 'message', role: 'user', content: [{ kind: 'text', text: 'Read the Gemini fixture.' }] },
          { kind: 'tool_call', callId: 'gemini-call', name: 'read_file', arguments: { encoding: 'json', value: '{"path":"fixture"}' } },
          { kind: 'tool_result', callId: 'gemini-call', content: [{ kind: 'text', text: 'GEMINI-TOOL-63' }] },
        ] };
    }), /simulated lost reply/);
    assert.ok(pendingSegment(stateDir, source.id));
    await client.close();
    client = await testClient(args, { env, cwd: dir });
    await client.initialize();
    const resume = await client.call('thread/resume', { threadId: source.id, excludeTurns: true,
      initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' } });
    if (routed) {
      assert.equal(resume.initialTurnsPage.data[0].id, geminiTurn.turnId);
      assert.deepEqual(resume.thread.turns, []);
    }
    if (!routed) {
      await recoverSync({ ...ctx, ownerId: randomUUID(), call: () => assert.fail('repeated injection') });
    }
    assert.equal(pendingSegment(stateDir, source.id), undefined);
    assert.equal(readLedger(stateDir, source.id).filter(row => row.turnId === geminiTurn.turnId).length, 1);
    const last = await runTurn(`openai/${openaiModel.slug}`);
    if (routed) {
      const params = { threadId: source.id, limit: 1, sortDirection: 'asc' };
      let page = await client.call('thread/turns/list', params);
      assert.equal(page.data[0].id, first);
      await client.close();
      client = await testClient(args, { env, cwd: dir });
      await client.initialize();
      await client.call('thread/resume', { threadId: source.id, excludeTurns: true });
      page = await client.call('thread/turns/list', { ...params, cursor: page.nextCursor });
      assert.equal(page.data[0].id, geminiTurn.turnId);
      assert.equal((await client.call('thread/turns/list', { ...params, cursor: page.nextCursor })).data[0].id, last);
      assert.equal((await client.call('thread/turns/list', { ...params, sortDirection: 'desc', cursor: page.backwardsCursor })).data[0].id, geminiTurn.turnId);
      const filter = { ...params, turnId: geminiTurn.turnId };
      assert.equal((await client.call('thread/items/list', { ...filter, cursor: { type: 'item', itemId: 'u' } })).data[0].item.id, 'a');
      assert.deepEqual((await client.call('thread/items/read', { ...filter, itemIds: ['a','u'] })).data.map(e => e.item.id), ['u','a']);
    }
    assert.equal(claudeRequests.length, 2, 'initial turn plus previous-model compaction');
    assert.equal(openaiRequests.length, 2, 'fallback compaction plus requested turn');
    assert.equal(selections[0].selected.model, `openai/${openaiModel.slug}`);
    for (const request of openaiRequests) {
      assert.equal(request.model, openaiModel.slug);
      assert.match(JSON.stringify(request.input), /BLUEBIRD-42/);
    }
    const meta = JSON.parse(openaiRequests[0].client_metadata['x-codex-turn-metadata']);
    assert.equal(meta.request_kind, 'compaction');
    assert.equal(meta.compaction.reason, 'model_downshift');
    assert.match(JSON.stringify(claudeRequests[1]), /GEMINI-TOOL-63/);
    assert.equal(openaiRequests[0].input.filter(item => item.call_id === 'gemini-call').length, 0);
    assert.equal(openaiRequests[0].input.filter(item => item.type === 'message' && item.role === 'assistant' &&
      item.content?.some(part => part.text?.includes('[Gemini tool call: read_file]') && part.text?.includes('GEMINI-TOOL-63'))).length, 1);
    assert.match(JSON.stringify(openaiRequests[1].input), /GEMINI-TOOL-63/);
    assert.deepEqual([...new Set(endpoints)], ['/v1/responses']);
    await client.close();
    assert.match(await readFile(source.path, 'utf8'), /"type":"compacted"/);
  });
