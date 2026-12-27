import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { createBridge, createCodec, catalog, translate } from './proxy/bridge.mjs';

const model = { id: 'claude-test', name: 'Test Claude', provider: 'anthropic', api: 'anthropic-messages', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 64000 };
const modelId = 'anthropic/claude-test';
const codec = createCodec(randomBytes(32));
const usage = { input: 12, output: 5, cacheRead: 20, cacheWrite: 3, totalTokens: 40 };
const assistant = content => ({ role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', usage, timestamp: Date.now() });
async function start(t, streamSimple, timeout, available = model) {
  const bridge = createBridge({ registry: { getAvailable: () => [available], streamSimple }, token: 'test-token', codec, requestTimeoutMs: timeout });
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  t.after(() => bridge.close());
  const url = `http://127.0.0.1:${bridge.server.address().port}`;
  const request = (body, options = {}) => fetch(`${url}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: JSON.stringify({ model: modelId, input: 'Hi', ...body }), ...options });
  return { url, request };
}
function events(text) { return text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))); }

test('compacted inline tools replay through HTTP with namespaced custom tool output', async t => {
  const declaration = { type: 'additional_tools', id: 'at_compacted', role: 'developer', tools: [
    { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec', description: 'Run code' }] },
  ] };
  const input = [declaration, { role: 'user', content: 'Continue' }];
  const before = structuredClone(input);
  const { request } = await start(t, async function* (_model, context) {
    assert.equal(context.tools.length, 1);
    assert.equal(context.tools[0].description, 'Run code');
    assert.deepEqual(context.tools[0].parameters.required, ['input']);
    assert.deepEqual(context.messages.map(message => message.role), ['user']);
    const message = assistant([{ type: 'toolCall', id: 'toolu_inline', name: context.tools[0].name,
      arguments: { input: 'text(42)' } }]);
    message.stopReason = 'toolUse';
    yield { type: 'done', reason: 'toolUse', message };
  });
  const response = await request({ input, stream: true });
  assert.equal(response.status, 200);
  const completed = events(await response.text()).at(-1);
  assert.equal(completed.type, 'response.completed');
  const call = completed.response.output.find(item => item.type === 'custom_tool_call');
  assert.equal(call.namespace, 'functions');
  assert.equal(call.name, 'exec');
  assert.equal(call.input, 'text(42)');
  assert.deepEqual(input, before);
});

test('current tools override historical tools including an explicitly empty list', () => {
  const input = [{ type: 'additional_tools', role: 'developer', tools: [
    { type: 'function', name: 'stale', parameters: { type: 'object' } },
    { type: 'function', name: 'current', description: 'old schema', parameters: { type: 'object' } },
  ] }, { role: 'user', content: 'Continue' }];
  const result = translate({ input, tools: [{ type: 'function', name: 'current', description: 'current schema',
    parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } } }] }, model, codec);
  assert.equal(result.context.tools.length, 1);
  assert.equal(result.context.tools[0].description, 'current schema');
  assert.deepEqual(result.context.tools[0].parameters.required, ['query']);
  assert.doesNotMatch(result.context.systemPrompt, /stale/);
  assert.deepEqual(translate({ input, tools: [] }, model, codec).context.tools, []);
});

test('later inline declarations update tools by namespace and name', () => {
  const declaration = (namespace, description) => ({ type: 'additional_tools', role: 'developer', tools: [
    { type: 'namespace', name: namespace, tools: [{ type: 'function', name: 'lookup', description, parameters: { type: 'object' } }] },
  ] });
  const result = translate({ input: [declaration('first', 'old'), declaration('second', 'separate'),
    declaration('first', 'new'), { role: 'user', content: 'Continue' }] }, model, codec);
  assert.deepEqual(result.context.tools.map(tool => tool.description), ['new', 'separate']);
  assert.equal(result.toolMap.size, 2);
  assert.throws(() => translate({ input: [{ type: 'additional_tools', tools: null }] }, model, codec), /Additional tools must be an array/);
});

// Exercise the HTTP handler without opening a socket; fake time controls the
// provider inactivity deadline independently of the client heartbeat.
function inMemoryRequest(t, streamSimple, requestTimeoutMs) {
  const bridge = createBridge({ registry: { getAvailable: () => [model], streamSimple }, token: 'test-token', codec, requestTimeoutMs });
  t.after(() => bridge.close());
  const req = Readable.from([Buffer.from(JSON.stringify({ model: modelId, input: 'Hi', stream: true }))]);
  Object.assign(req, { headers: { authorization: 'Bearer test-token' }, method: 'POST', url: '/v1/responses' });
  let output = '';
  const res = new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } });
  res.writeHead = () => { res.headersSent = true; };
  const finished = once(res, 'finish').then(() => events(output));
  bridge.server.emit('request', req, res);
  return finished;
}

test('provider activity extends the timeout beyond the total request duration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const finished = inMemoryRequest(t, async function* (_model, _context, { signal }) {
    const partial = assistant([{ type: 'text', text: '' }]);
    yield { type: 'text_start', contentIndex: 0, partial };
    for (let i = 0; i < 3; i++) {
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(signal.aborted, false);
      partial.content[0].text += 'a';
      yield { type: 'text_delta', contentIndex: 0, delta: 'a', partial };
    }
    yield { type: 'done', reason: 'stop', message: partial };
  }, 100);
  await new Promise(setImmediate);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60);
    await new Promise(setImmediate);
  }
  const data = await finished;
  assert.equal(data.at(-1).type, 'response.completed');
  assert.equal(data.at(-1).response.output[0].content[0].text, 'aaa');
});

test('client heartbeats do not keep a stalled provider alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const finished = inMemoryRequest(t, async function* (_model, _context, { signal }) {
    yield { type: 'text_start', contentIndex: 0, partial: assistant([{ type: 'text', text: '' }]) };
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    yield { type: 'error', error: { errorMessage: 'aborted' } };
  }, 40000);
  await new Promise(setImmediate);
  t.mock.timers.tick(40000);
  const data = await finished;
  assert.ok(data.some(event => event.type === 'response.in_progress'));
  assert.equal(data.at(-1).type, 'response.failed');
  assert.match(data.at(-1).response.error.message, /Provider idle timeout/);
});

test('catalog uses Pi limits, supported inputs and valid coding instructions', () => {
  const entry = catalog([model]).models[0];
  assert.equal(entry.context_window, 1000000);
  assert.equal(entry.default_reasoning_level, 'medium');
  assert.ok(entry.model_messages.instructions_template.includes('Codex CLI'));
  assert.ok(!entry.model_messages.instructions_template.includes('"command":["apply_patch"'));
});

test('catalog exposes extended efforts only when Pi maps them to native levels', () => {
  const levels = overrides => catalog([{ ...model, ...overrides }]).models[0].supported_reasoning_levels.map(item => item.effort);
  assert.deepEqual(levels({}), ['low', 'medium', 'high']);
  assert.deepEqual(levels({ thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(levels({ thinkingLevelMap: { xhigh: null, max: 'max' } }), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(levels({ thinkingLevelMap: { low: null, xhigh: 'high', max: null } }), ['medium', 'high']);
  assert.deepEqual(levels({ reasoning: false, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }), []);
});

test('extended efforts reach Pi unchanged', async t => {
  for (const effort of ['xhigh', 'max']) {
    const { request } = await start(t, async function* (_model, _context, options) {
      assert.equal(options.reasoning, effort);
      yield { type: 'done', reason: 'stop', message: assistant([{ type: 'text', text: 'OK' }]) };
    });
    assert.equal((await request({ reasoning: { effort } })).status, 200);
  }
});

test('preserves namespace calls, parallel calls, custom inputs, developer instructions and images', () => {
  const encrypted = codec.seal({ type: 'thinking', thinking: 'plan', thinkingSignature: 'signed' }, modelId);
  const request = { model: modelId, instructions: 'base', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }, { type: 'custom', name: 'apply_patch' }] }], input: [
    { role: 'developer', content: 'extra' }, { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }] },
    { type: 'reasoning', encrypted_content: encrypted },
    { type: 'function_call', namespace: 'functions', name: 'exec_command', call_id: 'call_1', arguments: '{"cmd":"pwd"}' },
    { type: 'custom_tool_call', namespace: 'functions', name: 'apply_patch', call_id: 'call_2', input: '*** Begin Patch\n*** End Patch' },
    { type: 'function_call_output', call_id: 'call_1', output: '/tmp' },
    { type: 'custom_tool_call_output', call_id: 'call_2', output: 'done' },
  ] };
  const result = translate(request, model, codec);
  assert.ok(result.context.systemPrompt.startsWith('base\n\n'));
  assert.equal(result.context.messages[0].role, 'system');
  assert.equal(result.context.messages[1].content[0].type, 'image');
  assert.equal(result.context.messages[2].content.length, 3);
  assert.equal(result.context.messages[2].content[0].thinkingSignature, 'signed');
  assert.equal(result.context.messages[2].content[2].arguments.input, '*** Begin Patch\n*** End Patch');
  assert.equal(result.context.messages[3].toolName, result.context.tools[0].name);
  assert.deepEqual(result.toolMap.get(result.context.tools[0].name), { name: 'exec_command', namespace: 'functions' });
});

test('tools keep readable names, reject case collisions and override stale planning instructions', () => {
  const result = translate({ instructions: 'You have access to update_plan.', input: 'Continue', tools: [
    { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'exec_command' }, { type: 'custom', name: 'apply_patch' }] },
    { type: 'namespace', name: 'other', tools: [{ type: 'function', name: 'exec_command' }] },
    { type: 'namespace', name: 'mcp__codex_worktrees__', tools: [{ type: 'function', name: 'create.worktree' }] },
  ] }, model, codec);
  const prompt = result.context.systemPrompt;
  assert.match(prompt, /update_plan tool is not available/);
  assert.deepEqual(result.context.tools.map(tool => tool.name), ['exec_command', 'apply_patch', 'other__exec_command', 'mcp__codex_worktrees__create_worktree']);
  assert.deepEqual(result.toolMap.get('mcp__codex_worktrees__create_worktree'), { name: 'create.worktree', namespace: 'mcp__codex_worktrees__' });
  assert.throws(() => translate({ input: 'Hi', tools: [{ type: 'function', name: 'Read' }, { type: 'function', name: 'read' }] }, model, codec), /Duplicate tool name/);
  const replay = translate({ tools: [{ type: 'function', name: 'exec_command' }], input: [
    { type: 'function_call', name: 'exec_command', call_id: 'old', arguments: '{}' },
    { type: 'function_call_output', call_id: 'old', output: 'done' },
    { type: 'function_call', name: 'tool_d4ea5c989ec1abc73f5fcebc e9d3e9d3', call_id: 'typo', arguments: '{}' },
    { type: 'function_call_output', call_id: 'typo', output: 'unsupported call: tool_d4ea5c989ec1abc73f5fcebc e9d3e9d3' },
  ] }, model, codec);
  assert.equal(replay.context.messages[0].content[0].name, 'exec_command');
  assert.equal(replay.context.messages[2].content[0].name, 'tool_d4ea5c989ec1abc73f5fcebc e9d3e9d3');
});

test('available plan tools are mapped normally and disabled requests forbid calls', () => {
  const tools = [{ type: 'function', name: 'update_plan', parameters: { type: 'object', properties: { plan: { type: 'array', items: { type: 'object', properties: { step: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } } } } } } }];
  const available = translate({ input: 'Plan', tools }, model, codec);
  assert.doesNotMatch(available.context.systemPrompt, /update_plan tool is not available/);
  assert.equal(available.context.tools[0].name, 'update_plan');
  const namespaced = translate({ input: 'Plan', tools: [{ type: 'namespace', name: 'functions', tools }] }, model, codec);
  assert.doesNotMatch(namespaced.context.systemPrompt, /update_plan tool is not available/);
  for (const unrelated of [
    [{ type: 'custom', name: 'update_plan' }],
    [{ type: 'function', name: 'update_plan' }],
    [{ type: 'namespace', name: 'billing', tools }],
  ]) assert.match(translate({ input: 'Plan', tools: unrelated }, model, codec).context.systemPrompt, /update_plan tool is not available/);
  for (const request of [{ tools: [] }, { tools, tool_choice: 'none' }]) {
    const result = translate({ input: 'Plan', ...request }, model, codec);
    assert.match(result.context.systemPrompt, /No tool calls are permitted/);
    assert.match(result.context.systemPrompt, /update_plan tool is not available/);
  }
});

test('undeclared calls go to Codex unchanged so the model can correct them', async t => {
  const { request } = await start(t, async function* () {
    yield { type: 'done', reason: 'toolUse', message: assistant([{ type: 'toolCall', id: 'bad', name: 'Update_Plan', arguments: {} }]) };
  });
  const response = await request({ stream: true, tools: [{ type: 'function', name: 'update_plan' }] });
  const data = events(await response.text());
  assert.equal(data.at(-1).type, 'response.completed');
  assert.deepEqual(data.at(-1).response.output.map(item => [item.type, item.name, item.namespace]), [['function_call', 'Update_Plan', undefined]]);
});

test('rejects unsupported inputs, broken tool history and altered reasoning', () => {
  for (const extra of [{ tools: [{ type: 'web_search' }] }, { previous_response_id: 'old' }, { input: [{ type: 'compaction' }] }, { input: [{ type: 'function_call_output', call_id: 'missing', output: '' }] }, { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'http://localhost/private' }] }] }]) {
    assert.throws(() => translate({ model: modelId, ...extra }, model, codec));
  }
  const encrypted = codec.seal({ type: 'thinking', thinking: 'secret', thinkingSignature: 'signature' }, modelId);
  assert.equal(codec.open(encrypted).model, modelId);
  assert.throws(() => codec.open(encrypted.slice(0, -5) + 'xxxxx'));
});

test('retries retained assistant output without requesting Claude prefill', async t => {
  const thinking = { type: 'thinking', thinking: 'Pending work', thinkingSignature: 'signed' };
  const reasoning = { type: 'reasoning', encrypted_content: codec.seal(thinking, modelId) };
  const text = { role: 'assistant', content: [{ type: 'output_text', text: 'I will now write the file.' }] };
  for (const tail of [[text], [reasoning, text], [reasoning, text, { role: 'developer', content: 'Keep the existing constraints.' }]]) {
    const input = [{ role: 'user', content: 'Finish the task.' }, ...tail];
    const original = structuredClone(input);
    const { request } = await start(t, async function* (_model, context) {
      assert.equal(context.messages.at(-1).role, 'user');
      assert.match(context.messages.at(-1).content[0].text, /^Continue from the previous assistant response/);
      const retained = context.messages.find(message => message.role === 'assistant');
      if (tail.includes(reasoning)) assert.deepEqual(retained.content[0], thinking);
      if (tail.includes(text)) assert.ok(retained.content.some(block => block.text === text.content[0].text));
      yield { type: 'done', reason: 'stop', message: assistant([{ type: 'text', text: 'Done' }]) };
    });
    assert.equal((await request({ input })).status, 200);
    assert.deepEqual(input, original);
  }
});

test('omits interrupted thinking-only turns, including old history and whitespace text', () => {
  const reasoning = { type: 'reasoning', encrypted_content: codec.seal({ type: 'thinking', thinking: 'unfinished', thinkingSignature: 'signed' }, modelId) };
  const user = { role: 'user', content: 'Finish the task.' };
  for (const tail of [[reasoning], [reasoning, { role: 'assistant', content: '   ' }], [reasoning, { role: 'developer', content: 'Keep the constraints.' }], [reasoning, user]]) {
    const input = [user, ...tail];
    const original = structuredClone(input);
    const { context } = translate({ input }, model, codec);
    assert.ok(context.messages.every(message => message.role !== 'assistant'));
    assert.deepEqual(context.messages[0].content, [{ type: 'text', text: user.content }]);
    assert.deepEqual(input, original);
  }
});

test('normal user and tool-result turns need no synthetic continuation', () => {
  const call = { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: '{}' };
  for (const input of [
    [{ role: 'user', content: 'Continue' }],
    [call],
    [call, { type: 'function_call_output', call_id: 'call_1', output: 'done' }],
  ]) {
    const { context } = translate({ input }, model, codec);
    assert.equal(context.messages.length, input.length);
  }
});

test('authenticates all endpoints and reports malformed input before inference', async t => {
  let calls = 0;
  const { url, request } = await start(t, () => { calls++; });
  assert.equal((await fetch(url + '/health')).status, 401);
  assert.equal((await request({ input: [{ type: 'compaction' }] })).status, 400);
  assert.equal(calls, 0);
});

test('streams text before completion and counts cached input tokens', async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { request } = await start(t, async function* (_model, context, options) {
    assert.equal(options.reasoning, 'medium');
    assert.equal(context.messages[0].content[0].text, 'Hi');
    const partial = assistant([{ type: 'text', text: '' }]);
    yield { type: 'start', partial };
    yield { type: 'text_start', contentIndex: 0, partial };
    partial.content[0].text = 'hello';
    yield { type: 'text_delta', contentIndex: 0, delta: 'hello', partial };
    await pending;
    yield { type: 'text_end', contentIndex: 0, partial };
    yield { type: 'done', reason: 'stop', message: partial };
  });
  const response = await request({ stream: true });
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('response.output_text.delta')) text += new TextDecoder().decode((await reader.read()).value);
  assert.ok(!text.includes('response.completed'));
  finish();
  while (true) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
  const data = events(text);
  assert.equal(data.at(-1).type, 'response.completed');
  assert.equal(data.at(-1).response.usage.input_tokens, 35);
  assert.equal(data.at(-1).response.usage.total_tokens, 40);
  assert.deepEqual(data.map(event => event.sequence_number), data.map((_, index) => index));
});

test('Claude updates appear before tools and replay only as signed blocks', async t => {
  const hold = Promise.withResolvers();
  t.after(hold.resolve);
  const signed = [
    { type: 'thinking', thinking: '', thinkingSignature: 'private' },
    { type: 'thinking', thinking: 'Checking file two.\n\n', thinkingSignature: 'update' },
  ];
  const call = { type: 'toolCall', id: 'read2', name: 'read', arguments: {} };
  const { request } = await start(t, async function* (_model, _context, options) {
    const payload = options.onPayload({ thinking: { type: 'adaptive' }, betas: ['existing'] });
    assert.equal(payload.thinking.display, 'updates');
    assert.deepEqual(payload.betas, ['existing', 'thinking-display-updates-2026-08-18']);
    const partial = assistant([...signed, call]);
    yield { type: 'thinking_end', contentIndex: 0, partial };
    yield { type: 'thinking_start', contentIndex: 1, partial };
    yield { type: 'thinking_delta', contentIndex: 1, delta: signed[1].thinking, partial };
    yield { type: 'thinking_end', contentIndex: 1, partial };
    yield { type: 'toolcall_start', contentIndex: 2, partial };
    await hold.promise;
    yield { type: 'done', reason: 'toolUse', message: partial };
  });
  const response = await request({ stream: true }, { signal: AbortSignal.timeout(5000) });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('function_call')) {
    const part = await reader.read();
    assert.equal(part.done, false);
    text += part.value;
  }
  const early = events(text);
  const update = early.findIndex(event => event.type === 'response.output_item.done' && event.item.phase === 'commentary');
  assert.ok(update >= 0 && update < early.findIndex(event => event.item?.type === 'function_call'));
  hold.resolve();
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    text += part.value;
  }
  const stream = events(text);
  assert.ok(!stream.some(event => event.type.startsWith('response.reasoning_summary')));
  const output = stream.at(-1).response.output;
  assert.deepEqual(output.map(item => item.type), ['reasoning', 'reasoning', 'message', 'function_call']);
  assert.equal(output[2].phase, 'commentary');
  assert.deepEqual(stream.filter(event => event.type === 'response.output_text.delta').map(event => event.delta), ['Checking file two.']);
  const replay = translate({ input: [...output, { type: 'function_call_output', call_id: call.id, output: 'ok' }] }, model, codec);
  assert.deepEqual(replay.context.messages[0].content, [...signed, call]);
});

test('overlapping Claude updates replay once in output and completion order', async t => {
  const signed = { type: 'thinking', thinking: 'Checking.\n', thinkingSignature: 'sig' };
  const call = { type: 'toolCall', id: 'read1', name: 'read', arguments: {} };
  const { request } = await start(t, async function* (_model, _context, options) {
    options.onPayload({ thinking: { type: 'adaptive' } });
    const partial = assistant([signed, call]);
    yield { type: 'thinking_start', contentIndex: 0, partial };
    yield { type: 'toolcall_start', contentIndex: 1, partial };
    yield { type: 'thinking_end', contentIndex: 0, partial };
    yield { type: 'toolcall_end', contentIndex: 1, partial };
    yield { type: 'done', reason: 'toolUse', message: partial };
  });
  const stream = events(await (await request({ stream: true })).text());
  const completed = stream.filter(event => event.type === 'response.output_item.done').map(event => event.item);
  const output = stream.at(-1).response.output;
  const result = { type: 'function_call_output', call_id: call.id, output: 'ok' };
  for (const items of [output, output.map(({ id, ...item }) => item), completed.map(({ id, ...item }) => item)]) {
    const replay = translate({ input: [...items, result] }, model, codec);
    assert.deepEqual(replay.context.messages[0].content, [signed, call]);
  }
  const [reasoning, tool, update] = output;
  const genuine = { ...update, id: 'msg_real' };
  const replay = translate({ input: [reasoning, genuine, tool, update, result] }, model, codec);
  assert.deepEqual(replay.context.messages[0].content, [signed, { type: 'text', text: 'Checking.' }, call]);
  const legacy = { ...reasoning, encrypted_content: codec.seal(signed, modelId, true) };
  const old = translate({ input: [legacy, update, genuine, tool, result] }, model, codec);
  assert.deepEqual(old.context.messages, replay.context.messages);
});

test('a length limit keeps signed Claude updates and discards unsigned fragments', async t => {
  const signed = { type: 'thinking', thinking: 'Checking.', thinkingSignature: 'sig' };
  const text = { type: 'text', text: 'Starting.' };
  const fragment = { type: 'thinking', thinking: 'Still chec', thinkingSignature: '' };
  const { request } = await start(t, async function* (_model, _context, options) {
    const payload = options.onPayload({ thinking: { type: 'enabled', budget_tokens: 2048 } });
    assert.deepEqual(payload.thinking, { type: 'enabled', budget_tokens: 2048, display: 'updates' });
    const partial = assistant([signed, text, fragment]);
    yield { type: 'thinking_end', contentIndex: 0, partial };
    yield { type: 'text_end', contentIndex: 1, partial };
    yield { type: 'thinking_start', contentIndex: 2, partial };
    yield { type: 'thinking_delta', contentIndex: 2, delta: fragment.thinking, partial };
    yield { type: 'done', reason: 'length', message: partial };
  });
  const stream = events(await (await request({ stream: true })).text());
  assert.equal(stream.at(-1).type, 'response.incomplete');
  assert.ok(!JSON.stringify(stream).includes(fragment.thinking));
  const output = stream.at(-1).response.output;
  assert.equal(output.at(-1).type, 'reasoning');
  assert.equal(output.at(-1).encrypted_content, undefined);
  assert.deepEqual(translate({ input: output }, model, codec).context.messages[0].content, [signed, text]);
});

test('Claude updates respect a model that explicitly disables Anthropic betas', async t => {
  const { request } = await start(t, async function* (_model, _context, options) {
    assert.equal(options.onPayload({ thinking: { type: 'adaptive', display: 'summarized' } }), undefined);
    yield { type: 'done', reason: 'stop', message: assistant([
      { type: 'thinking', thinking: 'Summary', thinkingSignature: 'sig' }, { type: 'text', text: 'Done' },
    ]) };
  }, undefined, { ...model, headers: { 'Anthropic-Beta': null } });
  const { output } = await (await request({})).json();
  assert.deepEqual(output.map(item => item.type), ['reasoning', 'message']);
  assert.equal(output[0].summary[0].text, 'Summary');
});

test('custom calls and signed reasoning survive a complete response and replay', async t => {
  const tools = [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'apply_patch' }] }];
  const { request } = await start(t, async function* (_model, context) {
    const partial = assistant([{ type: 'thinking', thinking: 'plan', thinkingSignature: 'late-signature' }, { type: 'toolCall', id: 'call_patch', name: context.tools[0].name, arguments: { input: 'patch content' } }]);
    yield { type: 'start', partial };
    yield { type: 'done', reason: 'toolUse', message: partial };
  });
  const response = await request({ tools, stream: true });
  const data = events(await response.text());
  const output = data.at(-1).response.output;
  assert.equal(output[1].type, 'custom_tool_call');
  assert.match(output[1].id, /^ctc_/);
  assert.equal(output[1].namespace, 'functions');
  assert.equal(output[1].input, 'patch content');
  const replay = translate({ model: modelId, tools, input: [...output, { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'ok' }] }, model, codec);
  assert.equal(replay.context.messages[0].content[0].thinkingSignature, 'late-signature');
  assert.equal(replay.context.messages[1].role, 'toolResult');
});

test('disconnect before the first output cancels provider work', async t => {
  let canceled, started;
  const signalSeen = new Promise(resolve => { canceled = resolve; });
  const providerStarted = new Promise(resolve => { started = resolve; });
  const { request } = await start(t, async function* (_model, _context, options) {
    yield { type: 'start', partial: assistant([]) };
    started();
    await new Promise(resolve => options.signal.addEventListener('abort', () => { canceled(); resolve(); }, { once: true }));
  });
  const client = new AbortController();
  const response = request({ stream: true }, { signal: client.signal }).catch(() => {});
  await providerStarted;
  client.abort();
  await response;
  await Promise.race([signalSeen, new Promise((_, reject) => setTimeout(() => reject(new Error('No cancellation')), 1500).unref())]);
});

test('length limits are not reported as successful complete responses', async t => {
  const { request } = await start(t, async function* () { yield { type: 'done', reason: 'length', message: assistant([{ type: 'text', text: 'partial' }]) }; });
  const data = events(await (await request({ stream: true })).text());
  assert.equal(data.at(-1).type, 'response.incomplete');
  assert.equal(data.at(-1).response.incomplete_details.reason, 'max_output_tokens');
});

test('provider errors use the response.failed event Codex understands', async t => {
  const { request } = await start(t, async function* () { yield { type: 'error', error: { errorMessage: '400 invalid_request: rejected' } }; });
  const data = events(await (await request({ stream: true })).text());
  assert.equal(data.at(-1).type, 'response.failed');
  assert.equal(data.at(-1).response.error.code, 'invalid_prompt');
  assert.match(data.at(-1).response.error.message, /rejected/);
});

test('thinking completes before tool calls, and replay preserves the original model after a switch', async t => {
  const tools = [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }];
  const { request } = await start(t, async function* (_model, context) {
    const partial = assistant([{ type: 'thinking', thinking: '' }]);
    yield { type: 'start', partial };
    yield { type: 'thinking_start', contentIndex: 0, partial };
    partial.content[0] = { type: 'thinking', thinking: 'plan', thinkingSignature: 'signature' };
    yield { type: 'thinking_delta', contentIndex: 0, delta: 'plan', partial };
    yield { type: 'thinking_end', contentIndex: 0, partial };
    partial.content.push({ type: 'toolCall', name: context.tools[0].name, id: 'c1', arguments: {} });
    yield { type: 'toolcall_start', contentIndex: 1, partial };
    yield { type: 'toolcall_end', contentIndex: 1, partial };
    yield { type: 'done', reason: 'toolUse', message: partial };
  });
  const data = events(await (await request({ tools, stream: true, reasoning: { summary: 'none' } })).text());
  const completed = data.filter(event => event.type === 'response.output_item.done').map(event => event.item);
  assert.deepEqual(completed.map(item => item.type), ['reasoning', 'function_call']);
  assert.equal(data.some(event => event.type.startsWith('response.reasoning_summary')), false);
  assert.deepEqual(completed[0].summary, []);
  const switched = { ...model, id: 'claude-other' };
  const replay = translate({ model: 'anthropic/claude-other', tools, input: [...completed.reverse(), { type: 'function_call_output', call_id: 'c1', output: 'ok' }] }, switched, codec);
  assert.equal(replay.context.messages[0].model, 'claude-test');
  assert.equal(replay.context.messages[0].content[0].type, 'thinking');
});

test('streams a custom tool input before toolcall_end without duplicating the prefix', async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const tools = [{ type: 'custom', name: 'apply_patch' }];
  const { request } = await start(t, async function* (_model, context) {
    const partial = assistant([{ type: 'toolCall', name: context.tools[0].name, id: 'custom1', arguments: {} }]);
    yield { type: 'start', partial };
    yield { type: 'toolcall_start', contentIndex: 0, partial };
    partial.content[0].arguments = { input: 'first line\n' };
    yield { type: 'toolcall_delta', contentIndex: 0, delta: '', partial };
    await hold;
    partial.content[0].arguments = { input: 'first line\nlast line' };
    yield { type: 'toolcall_end', contentIndex: 0, partial };
    yield { type: 'done', reason: 'toolUse', message: partial };
  });
  const response = await request({ tools, stream: true });
  const reader = response.body.getReader(); let text = '';
  while (!text.includes('response.custom_tool_call_input.delta')) text += new TextDecoder().decode((await reader.read()).value);
  assert.ok(!text.includes('response.completed'));
  release();
  while (true) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); }
  const deltas = events(text).filter(event => event.type === 'response.custom_tool_call_input.delta');
  assert.equal(deltas.map(event => event.delta).join(''), 'first line\nlast line');
});

test('completes commentary before a slow tool input so Codex restores working status', async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const { request } = await start(t, async function* (_model, context) {
    const partial = assistant([{ type: 'text', text: 'I will write the file now.' }]);
    yield { type: 'text_start', contentIndex: 0, partial };
    yield { type: 'text_delta', contentIndex: 0, delta: partial.content[0].text, partial };
    yield { type: 'text_end', contentIndex: 0, partial };
    partial.content.push({ type: 'toolCall', id: 'patch1', name: context.tools[0].name, arguments: {} });
    yield { type: 'toolcall_start', contentIndex: 1, partial };
    await hold;
    partial.content[1].arguments = { input: '*** Begin Patch\n*** End Patch' };
    yield { type: 'toolcall_end', contentIndex: 1, partial };
    yield { type: 'done', reason: 'toolUse', message: partial };
  });
  const response = await request({ stream: true, tools: [{ type: 'custom', name: 'apply_patch' }] });
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('custom_tool_call')) text += new TextDecoder().decode((await reader.read()).value);
  const data = events(text);
  const commentary = data.find(event => event.type === 'response.output_item.done');
  assert.equal(commentary.item.phase, 'commentary');
  assert.equal(commentary.item.content[0].text, 'I will write the file now.');
  assert.ok(data.indexOf(commentary) < data.findIndex(event => event.item?.type === 'custom_tool_call'));
  assert.ok(!data.some(event => event.type === 'response.completed'));
  release();
  while (!(await reader.read()).done) {}
});

test('the last text of a stopped response is a final answer, with or without streaming block events', async t => {
  for (const streamed of [true, false]) {
    const { request } = await start(t, async function* () {
      const partial = assistant([{ type: 'text', text: 'Finished.' }]);
      if (streamed) {
        yield { type: 'text_start', contentIndex: 0, partial };
        yield { type: 'text_end', contentIndex: 0, partial };
      }
      yield { type: 'done', reason: 'stop', message: partial };
    });
    const data = events(await (await request({ stream: true })).text());
    assert.equal(data.find(event => event.type === 'response.output_item.done').item.phase, 'final_answer');
    assert.equal(data.at(-1).response.output[0].phase, 'final_answer');
  }
});

test('a Claude usage limit before output holds the response without headers, then retries', async t => {
  const resetsAt = Date.now() + 40;
  const usageReader = { claude: async () => ({ windows: [{ usedPercent: 100, resetsAt }] }) };
  let calls = 0;
  const bridge = createBridge({ token: 'test-token', codec, usageReader, limitStepMs: 5,
    limitPolicy: { anthropic: true, maxWaitMs: 60000, marginMs: 0, maxCycles: 3 },
    registry: { getAvailable: () => [model], async *streamSimple() {
      if (++calls === 1) { yield { type: 'error', error: { errorMessage: '429 rate_limit_error' } }; return; }
      yield { type: 'done', reason: 'stop', message: assistant([{ type: 'text', text: 'after reset' }]) };
    } } });
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  t.after(() => bridge.close());
  const response = await fetch(`http://127.0.0.1:${bridge.server.address().port}/v1/responses`, { method: 'POST',
    headers: { authorization: 'Bearer test-token' }, body: JSON.stringify({ model: modelId, input: 'Hi', stream: true }) });
  assert.ok(Date.now() >= resetsAt, 'response headers arrived before the reset');
  const data = events(await response.text());
  assert.equal(calls, 2);
  assert.equal(data.filter(event => event.type === 'response.created').length, 1);
  assert.equal(data.at(-1).response.output[0].content[0].text, 'after reset');
});

test('an OpenAI usage limit waits only when enabled and otherwise reaches Codex unchanged', async t => {
  const limit = JSON.stringify({ error: { type: 'usage_limit_reached', message: 'limit', resets_at: Math.floor(Date.now() / 1000) } });
  for (const enabled of [true, false]) {
    let calls = 0;
    const bridge = createBridge({ token: 'test-token', codec, registry: { getAvailable: () => [] }, limitStepMs: 5,
      limitPolicy: { openai: enabled, maxWaitMs: 60000, marginMs: 0, maxCycles: 3 },
      openai: { catalog: { models: [{ slug: 'gpt-6-astra' }] }, fetchImpl: async () => ++calls === 1
        ? new Response(limit, { status: 429, headers: { 'content-type': 'application/json', 'x-codex-primary-used-percent': '100' } })
        : new Response('event: response.completed\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'turn' } }) } });
    bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
    t.after(() => bridge.close());
    const response = await fetch(`http://127.0.0.1:${bridge.server.address().port}/v1/responses`, { method: 'POST',
      headers: { 'x-codex-bridge-token': 'test-token', authorization: 'Bearer native' }, body: JSON.stringify({ model: 'gpt-6-astra', input: 'Hi' }) });
    if (enabled) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-codex-turn-state'), 'turn');
      assert.equal(calls, 2);
    } else {
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('x-codex-primary-used-percent'), '100');
      assert.equal(await response.text(), limit);
      assert.equal(calls, 1);
    }
  }
});

test('Gemini models requested via /v1/responses return a clear 400 ACP error instead of a Pi login 404', async t => {
  const { request } = await start(t, async function* () {});
  const response = await request({ model: 'gemini/gemini-4-neon' });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(body.error.message, /Antigravity ACP.*\/v1\/responses/);
});
