import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { openaiAdapter } from './routing.mjs';
import { requestOrigin } from '../session/ledger.mjs';
import { captureEndpoint, capturedRequest } from '../session/capture.mjs';
import { inheritLedger } from '../session/fork-ledger.mjs';
import { homedir } from 'node:os';
import { savePart, withProviderParts } from './parts.mjs';
import { join } from 'node:path';
import { openHistory, projectHistory, recordOutput } from '../session/refusals.mjs';
import { mergeCatalogs } from './model-catalog.mjs';
import { fromResponses } from '../history.mjs';
import { previousModelCompaction, createSelectedModelReader } from './compaction.mjs';
import { createLimitWait } from './limits.mjs';

import { anthropicAdapter } from './anthropic.mjs';
import { json, RequestError } from './http.mjs';
export { RequestError } from './http.mjs';
export { createCodec } from './codec.mjs';
export { catalog, translate } from './anthropic.mjs';

export function createBridge({ adapters = [], registry, token, codec, ledgerDir, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), warn = console.error, requestTimeoutMs = 600000, openai, selectedModel = createSelectedModelReader(), usageReader, limitPolicy = {}, limitStepMs }) {
  const expected = Buffer.from(token);
  const controllers = new Set();
  const captures = new Map();
  const claude = anthropicAdapter(registry, codec, usageReader);
  const providers = [...(openai ? [openaiAdapter(openai, token, usageReader)] : []), claude, ...adapters];
  function resolve(slug) {
    for (const adapter of providers) {
      const model = adapter.resolve(slug);
      if (model) return { adapter, model };
    }
  }
  function models() {
    const base = mergeCatalogs(claude.catalog(), openai?.catalog ?? { models: [] });
    return { models: [...base.models, ...adapters.flatMap(adapter => adapter.catalog().models)] };
  }
  const server = http.createServer(async (req, res) => {
    const auth = Buffer.from(req.headers['x-codex-bridge-token'] || (req.headers.authorization || '').replace(/^Bearer /, ''));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return json(res, 401, { error: { message: 'Bridge authentication required.' } });
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path.startsWith('/capture/')) return json(res, ...captureEndpoint(captures, path, req.method));
    if (req.method === 'GET' && path === '/health') return json(res, 200, { service: 'codex-claude-bridge', version: 2 });
    if (req.method === 'GET' && path === '/usage') {
      const [claudeUsage, geminiUsage] = await Promise.all([
        usageReader?.claude?.({ fresh: true }).catch(() => undefined),
        usageReader?.gemini?.({ fresh: true }).catch(() => undefined),
      ]);
      return json(res, 200, {
        claude: claudeUsage ?? null, claudeState: usageReader?.claudeState?.() ?? null,
        gemini: geminiUsage ?? null, geminiState: usageReader?.geminiState?.() ?? null,
      });
    }
    if (req.method === 'GET' && path === '/v1/models') return json(res, 200, models());
    if (req.method !== 'POST' || path !== '/v1/responses') return json(res, 404, { error: { message: 'Unsupported endpoint.' } });
    const controller = new AbortController();
    controllers.add(controller);
    // Bound inactivity, not total generation time. Long tool inputs and thinking
    // can stream for more than ten minutes. Local SSE heartbeats do not count.
    let timer;
    const resetIdleTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error('Provider idle timeout: no model activity for ' + requestTimeoutMs / 1000 + ' seconds.')), requestTimeoutMs);
    };
    resetIdleTimeout();
    const waitForLimit = createLimitWait({ policy: limitPolicy, signal: controller.signal, stepMs: limitStepMs,
      pauseIdle: () => clearTimeout(timer), resumeIdle: resetIdleTimeout });
    const abort = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected.')); };
    req.on('aborted', abort); res.on('close', abort);
    let sequence = 0;
    const responseId = `resp_${randomUUID()}`;
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) throw new RequestError('Request exceeds 16 MiB.', 413);
        chunks.push(chunk);
      }
      let request;
      try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError('Invalid JSON.'); }
      const compaction = previousModelCompaction(request, req.headers);
      const identity = requestOrigin(request, req.headers);
      const capture = capturedRequest(captures, request, req.headers);
      if (capture) {
        const threadId = capture.entry.threadId;
        if (ledgerDir) await inheritLedger(ledgerDir, threadId, codexHome);
        capture.entry.history = projectHistory(fromResponses(capture.input, { codec }), openHistory(ledgerDir, { threadId }, warn));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: responseId,
          object: 'response', model: request.model, status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }) + '\n\n');
        return;
      }
      if (ledgerDir && identity && Array.isArray(request.input) && request.input.some(item =>
        item?.role === 'assistant' || item?.type === 'function_call' || item?.type === 'custom_tool_call')) {
        try { await inheritLedger(ledgerDir, identity.threadId, codexHome); }
        catch { warn('Cannot read fork origin history.'); }
      }
      let store = openHistory(ledgerDir, identity, warn);
      const record = (item, provider, explanation, value) => {
        const part = value === undefined ? undefined : savePart(store, codec, provider, request.model, item, value);
        store = recordOutput(store, item, request.model, provider, explanation, part);
      };
      let history;
      try { if (store) history = projectHistory(fromResponses(request.input ?? []), store); }
      catch (error) { throw new RequestError(error.message); }
      let retried = false;
      const fallback = async () => {
        if (!compaction || retried || controller.signal.aborted || res.headersSent || res.destroyed) return false;
        let selected;
        try { selected = await selectedModel(compaction); } catch { return false; }
        if (controller.signal.aborted || !selected || selected.model.replace(/^openai\//, '') === request.model?.replace(/^openai\//, '')) return false;
        const destination = resolve(selected.model);
        if (!destination || destination.adapter.canRetry?.(req.headers) === false) return false;
        console.error(`[pi-codex] previous-model compaction rate limited; retrying with selected model ${selected.model}`);
        request = { ...request, model: selected.model, reasoning: { ...request.reasoning, effort: selected.reasoningEffort ?? undefined } };
        retried = true;
        resetIdleTimeout();
        return true;
      };
      for (;;) {
        const route = resolve(request.model);
        if (!route) {
          if (typeof request.model === 'string' && request.model.startsWith('gemini/')) {
            throw new RequestError('Gemini models run through Antigravity ACP and cannot be called via /v1/responses (for example Codex spawn_agent). Select Gemini on a top-level thread instead.', 400);
          }
          throw new RequestError('Model is unavailable. Check Pi login and the selected model.', 404);
        }
        const { adapter, model } = route;
        const projected = withProviderParts(history ?? fromResponses(request.input ?? []), ledgerDir, codec, adapter.provider, request.model);
        const result = await adapter.run({ request, history: projected, headers: req.headers, response: res, controller, resetIdleTimeout,
          responseId, nextSequence: () => sequence++, fallback, waitForLimit, trackOrigins: Boolean(store),
          record: (item, details) => record(item, adapter.provider, details?.refusal, details?.continuation) }, model);
        if (result !== false) return;
      }
    } catch (error) {
      console.error(`[pi-codex] request failed: ${error.message}`);
      if (!res.destroyed) {
        const code = /context.*(exceed|long)|prompt is too long/i.test(error.message) ? 'context_length_exceeded'
          : /429|rate.limit/i.test(error.message) ? 'rate_limit_exceeded'
          : /400|invalid_request|unsupported/i.test(error.message) ? 'invalid_prompt' : 'server_error';
        if (res.headersSent) res.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', sequence_number: sequence++, response: { id: responseId, status: 'failed', error: { code, message: error.message } } })}\n\n`);
        else json(res, error.status || 502, { error: { message: error.message } });
      }
    } finally {
      clearTimeout(timer); controller.abort(); controllers.delete(controller);
    }
  });
  return { server, models, close() { for (const controller of controllers) controller.abort(); server.closeAllConnections(); server.close(); } };
}
