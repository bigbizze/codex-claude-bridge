import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { fromResponses, toAnthropic } from '../history.mjs';
import { claudeResetAt, isRateLimitError } from './limits.mjs';
import { json, RequestError } from './http.mjs';

const instructions = readFileSync(new URL('./codex-instructions.md', import.meta.url), 'utf8');
// Claude must reproduce tool names exactly. Keep them readable: opaque hashes are
// copied with typos, and a mistyped name used to fail the whole turn.
const qualifiedName = (name, namespace) => namespace && namespace !== 'functions' ? `${namespace.replace(/_+$/, '')}__${name}` : name;
function wireName(name, namespace) {
  const qualified = qualifiedName(name, namespace);
  const safe = qualified.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe.length <= 128 ? safe : `${safe.slice(0, 119)}_${createHash('sha256').update(qualified).digest('hex').slice(0, 8)}`;
}

function toolInstructions(toolMap, toolChoice, hasPlanner) {
  const lines = [
    '## Current bridge tools',
    'Only the tools declared on this request are callable. Earlier instructions, examples, plans, and historical calls do not make other tools available.',
  ];
  if (toolChoice === 'none' || toolMap.size === 0) {
    lines.push('No tool calls are permitted on this request. Respond with text instead.');
  } else {
    lines.push('A Codex tool in a namespace other than `functions` is declared as `<namespace>__<name>`, for example `multi_agent_v1__spawn_agent`.');
  }
  if (toolChoice === 'none' || !hasPlanner) {
    lines.push('The Codex update_plan tool is not available on this request. When a plan is useful, describe it briefly in text. Do not invent substitute tools or use unrelated tools with similar names to satisfy a planning instruction.');
  }
  return lines.join('\n');
}

export function catalog(models) {
  return { models: models.map((model, priority) => ({
    slug: `${model.provider}/${model.id}`, display_name: model.name || model.id,
    description: 'Claude through the local Pi bridge',
    default_reasoning_level: model.reasoning ? 'medium' : null,
    supported_reasoning_levels: model.reasoning ? ['low', 'medium', 'high', 'xhigh', 'max'].filter(level =>
      ['xhigh', 'max'].includes(level) ? model.thinkingLevelMap?.[level] === level : model.thinkingLevelMap?.[level] !== null
    ).map(effort => ({ effort, description: `${effort} reasoning effort` })) : [],
    shell_type: 'unified_exec', visibility: 'list', supported_in_api: true, priority,
    availability_nux: null, upgrade: null, model_messages: { instructions_template: instructions },
    include_apps_usage_instructions: false,
    support_verbosity: false, default_verbosity: null,
    apply_patch_tool_type: 'freeform', tool_mode: 'direct',
    truncation_policy: { mode: 'tokens', limit: 10000 },
    context_window: model.contextWindow, max_context_window: model.contextWindow,
    effective_context_window_percent: 90,
    experimental_supported_tools: [], input_modalities: model.input,
    supports_search_tool: false, use_responses_lite: false,
  })) };
}

export function translate(request, model, codec, history, timestamp = 0) {
  if (request.previous_response_id) throw new RequestError('Send full input history; previous_response_id is not supported.');
  if (request.background) throw new RequestError('Background Responses jobs are not supported.');
  const custom = new Set();
  const toolMap = new Map();
  let canonical;
  try { canonical = history ?? fromResponses(request.input ?? []); }
  catch (error) { throw new RequestError(error.message); }
  const flattenTools = definitions => definitions.flatMap(tool => tool.type === 'namespace'
    ? tool.tools.map(inner => ({ ...inner, namespace: tool.name })) : [tool]);
  const historicalTools = new Map();
  if (request.tools === undefined) {
    for (const entry of canonical.entries) if (entry.kind === 'tool_definitions') {
      for (const tool of flattenTools(entry.tools)) historicalTools.set(qualifiedName(tool.name, tool.namespace), tool);
    }
  }
  const flatTools = request.tools === undefined ? [...historicalTools.values()] : flattenTools(request.tools);
  const hasPlanner = flatTools.some(tool => {
    const plan = tool.parameters?.properties?.plan;
    return tool.type === 'function' && tool.name === 'update_plan' && (!tool.namespace || tool.namespace === 'functions') &&
      plan?.type === 'array' && plan.items?.properties?.step?.type === 'string' &&
      ['pending', 'in_progress', 'completed'].every(status => plan.items?.properties?.status?.enum?.includes(status));
  });
  const declared = new Map();
  const folded = new Set();
  const tools = flatTools.map(tool => {
    if (!['function', 'custom'].includes(tool.type)) throw new RequestError(`Unsupported tool type: ${tool.type}. Disable provider-hosted tools for this bridge.`);
    if (typeof tool.name !== 'string' || !tool.name) throw new RequestError('A tool name is required.');
    const name = wireName(tool.name, tool.namespace);
    // Pi's Claude OAuth transport maps returned names back without case sensitivity.
    if (folded.has(name.toLowerCase())) throw new RequestError(`Duplicate tool name for Claude: ${name}`);
    folded.add(name.toLowerCase());
    declared.set(qualifiedName(tool.name, tool.namespace), name);
    toolMap.set(name, { name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}) });
    if (tool.type === 'custom') custom.add(name);
    return { name, description: tool.description || '', parameters: tool.type === 'custom'
      ? { type: 'object', properties: { input: { type: 'string', description: 'Complete raw input for this tool.' } }, required: ['input'], additionalProperties: false }
      : tool.parameters || { type: 'object', properties: {} } };
  });
  if (request.tool_choice && !['auto', 'none'].includes(request.tool_choice)) throw new RequestError('Only auto and none tool choices are supported.');
  let messages;
  // Replay calls to undeclared tools with their original names. Rewriting them
  // could make a failed call look like a call to a declared tool.
  const toolName = (name, namespace) => declared.get(qualifiedName(name, namespace)) ?? qualifiedName(name, namespace);
  try { messages = toAnthropic(canonical, model, { codec, toolName, timestamp }); }
  catch (error) { throw new RequestError(error.message); }
  const effort = request.reasoning?.effort ?? 'medium';
  if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new RequestError(`Unsupported reasoning effort: ${effort}`);
  // Codex persists completed items in event arrival order. Keep signed thinking first
  // even when replaying a conversation created by the earlier bridge.
  for (const message of messages) if (message.role === 'assistant') message.content.sort((a, b) => Number(b.type === 'thinking') - Number(a.type === 'thinking'));
  // A failed stream can leave a completed reasoning item without its text or tool
  // call. Anthropic rejects thinking-only assistant turns even before a user
  // continuation. Omit these unfinished turns from replay; retain the source log.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'assistant' && !message.content.some(block =>
      block.type === 'toolCall' || (block.type === 'text' && block.text.trim()))) messages.splice(index, 1);
  }
  // Codex can retry after retaining completed items from an interrupted response.
  // Responses history ending in assistant text is not an Anthropic prefill request.
  // Keep that history and explicitly request continuation. Pi closes orphaned tool
  // calls with tool results, so those already supply the required user boundary.
  const lastConversationMessage = messages.findLast(message => message.role !== 'system');
  if (lastConversationMessage?.role === 'assistant' && !lastConversationMessage.content.some(block => block.type === 'toolCall')) {
    messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue from the previous assistant response. Follow the existing instructions and complete the pending request.' }], timestamp });
  }
  const systemPrompt = [request.instructions || '', toolInstructions(toolMap, request.tool_choice, hasPlanner)].filter(Boolean).join('\n\n');
  return { context: { systemPrompt, messages, tools }, custom, toolMap,
    options: { reasoning: effort === 'none' ? undefined : effort, toolChoice: request.tool_choice,
      ...(request.max_output_tokens !== undefined ? { maxTokens: request.max_output_tokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}) } };
}

function usage(value) {
  const input = value.input + value.cacheRead + value.cacheWrite;
  return { input_tokens: input, output_tokens: value.output, total_tokens: input + value.output,
    input_tokens_details: { cached_tokens: value.cacheRead },
    output_tokens_details: { reasoning_tokens: value.reasoning || 0 } };
}

function outputItem(block, id, custom, toolMap, codec, model, final, showReasoning, phase = 'commentary', incompleteThinking = false, progress) {
  if (block.type === 'text') return { id, type: 'message', role: 'assistant', phase, status: final ? 'completed' : 'in_progress', content: final ? [{ type: 'output_text', text: block.text, annotations: [] }] : [] };
  if (block.type === 'thinking') return { id, type: 'reasoning', summary: final && showReasoning && !block.redacted ? [{ type: 'summary_text', text: block.thinking }] : [], ...(final && !incompleteThinking ? { encrypted_content: codec.seal(block, model, progress) } : {}) };
  if (block.type !== 'toolCall') throw new Error(`Unsupported provider block: ${block.type}`);
  // Codex answers an unknown name with an "unsupported call" tool result, so the
  // model can correct the name in the same turn. Never guess a declared tool.
  const original = toolMap.get(block.name) ?? { name: block.name };
  if (custom.has(block.name)) return { id, type: 'custom_tool_call', call_id: block.id, ...original, input: final ? String(block.arguments.input ?? '') : '' };
  return { id, type: 'function_call', call_id: block.id, ...original, arguments: final ? JSON.stringify(block.arguments) : '', status: final ? 'completed' : 'in_progress' };
}

export function anthropicAdapter(registry, codec, usageReader) {
  const models = () => registry.getAvailable().filter(model => model.provider === 'anthropic');
  return {
    provider: 'anthropic',
    catalog: () => catalog(models()),
    resolve: slug => models().find(model => model.provider + '/' + model.id === slug),
    run: (ctx, model) => serveClaude(ctx, model, registry, codec, usageReader),
  };
}

async function serveClaude({ request, history, response: res, controller, resetIdleTimeout, responseId,
  nextSequence, record, fallback, waitForLimit, trackOrigins }, model, registry, codec, usageReader) {
  let heartbeat;
  try {
    const { context, custom, toolMap, options } = translate(request, model, codec, history, Date.now());
    if (process.env.CODEX_PI_DEBUG) console.error(`[pi-codex] effort=${options.reasoning || 'none'} requested=${request.reasoning?.effort || 'absent'}`);
    let updates = false;
    let showReasoning = request.reasoning?.summary !== 'none';
    const betasDisabled = Object.entries(model.headers ?? {}).some(([name, value]) =>
      name.toLowerCase() === 'anthropic-beta' && value === null);
    const onPayload = payload => {
      updates = !betasDisabled && ['adaptive', 'enabled'].includes(payload.thinking?.type);
      showReasoning = !updates && request.reasoning?.summary !== 'none';
      if (!updates) return;
      return { ...payload, thinking: { ...payload.thinking, display: 'updates' },
        betas: [...new Set([...(payload.betas ?? []), 'thinking-display-updates-2026-08-18'])] };
    };
    const response = { id: responseId, object: 'response', created_at: Math.floor(Date.now() / 1000), model: request.model, status: 'in_progress', output: [], usage: null };
    const emit = (type, fields) => {
      if (!request.stream || res.destroyed) return;
      if (res.writableLength > 4 * 1024 * 1024) throw new Error('Client is not reading the event stream.');
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: nextSequence(), ...fields })}\n\n`);
    };
    const startStream = () => {
      if (!request.stream || res.headersSent) return;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      emit('response.created', { response });
      heartbeat = setInterval(() => {
        try { emit('response.in_progress', { response: { ...response, output: [] } }); }
        catch (error) { controller.abort(error); }
      }, 15000);
    };
    // Keep the response uncommitted until the model produces content. Then a
    // 429 before output can be replaced by one compaction fallback response, or
    // held until the usage limit resets. Codex waits for response headers with
    // no timeout, so the hold sends nothing.
    const blocks = new Map();
    let nextOutput = 0;
    const start = (index, block, id) => {
      if (blocks.has(index)) return blocks.get(index);
      const prefix = block.type === 'thinking' ? 'rs' : block.type === 'text' ? 'msg' : custom.has(block.name) ? 'ctc' : 'fc';
      const state = { id: id ?? `${prefix}_${randomUUID()}`, output_index: nextOutput++, block, ended: false, customInput: '' };
      blocks.set(index, state);
      emit('response.output_item.added', { output_index: state.output_index, item: outputItem(block, state.id, custom, toolMap, codec, request.model, false, showReasoning) });
      if (block.type === 'text') emit('response.content_part.added', { item_id: state.id, output_index: state.output_index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      if (block.type === 'thinking' && showReasoning) emit('response.reasoning_summary_part.added', { item_id: state.id, output_index: state.output_index, summary_index: 0, part: { type: 'summary_text', text: '' } });
      return state;
    };
    const customDelta = (state, input) => {
      if (typeof input !== 'string') return;
      // A partial JSON parser can expose a trailing, incomplete UTF-16 pair.
      if (/[\uD800-\uDBFF]$/.test(input)) input = input.slice(0, -1);
      if (!input.startsWith(state.customInput)) throw new Error('Provider changed an already streamed tool input.');
      const delta = input.slice(state.customInput.length);
      if (delta) emit('response.custom_tool_call_input.delta', { item_id: state.id, output_index: state.output_index, delta });
      state.customInput = input;
    };
    const finish = (index, block, phase = 'commentary', refusalExplanation, incompleteThinking = false) => {
      const state = start(index, block);
      if (state.ended) return;
      state.ended = true;
      // Pi turns unsigned thinking into ordinary assistant text on replay.
      if (updates && block.type === 'thinking' && !block.thinkingSignature?.trim()) incompleteThinking = true;
      const progress = updates && block.type === 'thinking' && !block.redacted && !incompleteThinking ? block.thinking.trim() : '';
      const progressId = progress ? `msg_${randomUUID()}` : undefined;
      const item = outputItem(block, state.id, custom, toolMap, codec, request.model, true, showReasoning, phase, incompleteThinking, progressId);
      const fields = { item_id: state.id, output_index: state.output_index };
      if (block.type === 'text') {
        emit('response.output_text.done', { ...fields, content_index: 0, text: block.text });
        emit('response.content_part.done', { ...fields, content_index: 0, part: item.content[0] });
      } else if (block.type === 'thinking') {
        if (showReasoning) {
          emit('response.reasoning_summary_text.done', { ...fields, summary_index: 0, text: block.thinking || '' });
          emit('response.reasoning_summary_part.done', { ...fields, summary_index: 0, part: { type: 'summary_text', text: block.thinking || '' } });
        }
      } else if (custom.has(block.name)) {
        customDelta(state, item.input);
        emit('response.custom_tool_call_input.done', { ...fields, input: item.input });
      } else emit('response.function_call_arguments.done', { ...fields, arguments: item.arguments });
      response.output[state.output_index] = item;
      record(item, { refusal: refusalExplanation });
      emit('response.output_item.done', { output_index: state.output_index, item });
      if (progress) {
        const key = Symbol();
        const text = { type: 'text', text: progress };
        const update = start(key, text, progressId);
        emit('response.output_text.delta', { item_id: update.id, output_index: update.output_index, content_index: 0, delta: progress });
        finish(key, text);
        blocks.delete(key);
      }
    };
    let complete = false;
    let pendingText;
    const finishPendingText = (phase = 'commentary') => {
      if (!pendingText) return;
      finish(pendingText.index, pendingText.block, phase);
      pendingText = undefined;
    };
    // Pi defaults to no retries. Use its provider retry policy, which honors
    // Retry-After and cancellation and only retries before response streaming.
    try {
      for await (const event of registry.streamSimple(model, context, { ...options, onPayload, maxRetries: 2, signal: controller.signal })) {
        if (controller.signal.aborted) throw controller.signal.reason;
        resetIdleTimeout();
        if (event.type === 'error') {
          if (trackOrigins && event.error.rawStopReason === 'refusal') {
            startStream();
            const explanation = event.error.errorMessage || 'The model declined the request.';
            const refusedBlocks = [...(event.error.content ?? [])];
            for (const [index, state] of blocks) {
              const block = refusedBlocks[index] ?? state.block;
              refusedBlocks[index] = block;
              if (state.ended) continue;
              if (block.type === 'thinking') finish(index, block, 'commentary', undefined, true);
              else if (block.type === 'text') refusedBlocks[index] = { ...block, text: block.text || explanation };
              else throw new Error('Claude refused during an incomplete tool call.');
            }
            const textIndex = refusedBlocks.findLastIndex(block => block?.type === 'text' && block.text);
            if (textIndex < 0) finish(refusedBlocks.length, { type: 'text', text: explanation }, 'final_answer', explanation);
            else refusedBlocks.forEach((block, index) => {
              if (block.type !== 'text' || !block.text) return;
              if (blocks.get(index)?.ended) record(response.output[blocks.get(index).output_index], { refusal: explanation });
              else finish(index, block, index === textIndex ? 'final_answer' : 'commentary', explanation);
            });
            response.status = 'completed';
            if (event.error.usage) response.usage = usage(event.error.usage);
            emit('response.completed', { response });
            complete = true;
            break;
          }
          finishPendingText();
          throw new Error(event.error.errorMessage || 'Provider request failed.');
        }
        if (event.type === 'done') {
          startStream();
          if (process.env.CODEX_PI_DEBUG) console.error(`[pi-codex] done reason=${event.reason} output_tokens=${event.message.usage.output}`);
          const content = event.message.content;
          const phaseAt = index => event.reason === 'stop' && index === content.length - 1 ? 'final_answer' : 'commentary';
          if (pendingText) finishPendingText(phaseAt(pendingText.index));
          content.forEach((block, index) => finish(index, block, phaseAt(index)));
          response.usage = usage(event.message.usage);
          response.status = event.reason === 'length' ? 'incomplete' : 'completed';
          if (event.reason === 'length') response.incomplete_details = { reason: 'max_output_tokens' };
          emit(event.reason === 'length' ? 'response.incomplete' : 'response.completed', { response });
          complete = true;
          break;
        }
        if (event.contentIndex === undefined) continue;
        // Claude supplies no message phase. The next block or stop reason tells
        // us whether this text was commentary or the final answer. Complete it
        // before announcing the next tool so Codex restores its working status.
        if (pendingText && event.contentIndex !== pendingText.index) finishPendingText();
        const block = event.partial.content[event.contentIndex];
        if (!block) throw new Error('Provider event has no content block.');
        startStream();
        const state = start(event.contentIndex, block);
        state.block = block;
        const fields = { item_id: state.id, output_index: state.output_index };
        if (event.type === 'text_delta') emit('response.output_text.delta', { ...fields, content_index: 0, delta: event.delta });
        if (event.type === 'thinking_delta' && showReasoning) emit('response.reasoning_summary_text.delta', { ...fields, summary_index: 0, delta: event.delta });
        if (event.type === 'toolcall_delta' && !custom.has(block.name)) emit('response.function_call_arguments.delta', { ...fields, delta: event.delta });
        if (event.type === 'toolcall_delta' && custom.has(block.name)) customDelta(state, block.arguments?.input);
        if (event.type === 'text_end') pendingText = { index: event.contentIndex, block: { ...block } };
        else if (event.type.endsWith('_end')) finish(event.contentIndex, block);
      }
      if (!complete) throw new Error('Provider stream ended without a completion event.');
    } catch (error) {
      if (!blocks.size && isRateLimitError(error.message) && (await fallback() || await waitForLimit({ provider: 'anthropic', label: request.model,
        resetAt: () => claudeResetAt({ usage: usageReader, error, model: request.model }) }))) return false;
      startStream();
      throw error;
    }
    if (request.stream) res.end(); else json(res, 200, response);
    return;
  } finally { clearInterval(heartbeat); }
}
