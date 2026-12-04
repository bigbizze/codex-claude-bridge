import { openaiResetAt } from "./limits.mjs";
import { RequestError } from "./http.mjs";
import { once } from 'node:events';
import { fromResponses, toOpenAI } from '../history.mjs';
import { trackedBody } from '../session/response-stream.mjs';

export function openaiRequest(request, history) {
  return { ...request, model: request.model?.replace(/^openai\//, ''), input: toOpenAI(history ?? fromResponses(request.input ?? [])) };
}

export async function forwardOpenAI({ request, history, record, headers, response, signal, onActivity, onRateLimit, fetchImpl = fetch, baseUrl }) {
  const forwarded = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream' });
  for (const name of ['authorization', 'chatgpt-account-id', 'openai-organization', 'openai-project', 'openai-beta', 'originator', 'version', 'session_id', 'conversation_id', 'x-codex-turn-metadata']) {
    if (typeof headers[name] === 'string') forwarded.set(name, headers[name]);
  }
  if (!forwarded.has('authorization')) throw new Error('OpenAI authentication is missing. Run codex login and restart the bridge.');
  const upstream = baseUrl || (forwarded.has('chatgpt-account-id') ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1');
  const result = await fetchImpl(`${upstream.replace(/\/$/, '')}/responses`, {
    method: 'POST', headers: forwarded, body: JSON.stringify(openaiRequest(request, history)), signal, redirect: 'error',
  });
  onActivity();
  const responseHeaders = {};
  for (const [name, value] of result.headers) {
    if (['content-type', 'cache-control', 'retry-after', 'www-authenticate', 'x-request-id'].includes(name) || name.startsWith('x-codex-') || name.startsWith('x-ratelimit-')) responseHeaders[name] = value;
  }
  // The 429 body is small JSON. Read it once so the handler can find the reset
  // time and Codex still gets the original body when there is no retry.
  if (result.status === 429 && onRateLimit) {
    const body = await result.text();
    if (await onRateLimit({ body, headers: result.headers })) return false;
    response.writeHead(result.status, responseHeaders);
    response.end(body);
    return;
  }
  response.writeHead(result.status, responseHeaders);
  if (result.body) {
    for await (const chunk of trackedBody(result, record, onActivity)) {
      onActivity();
      if (!response.write(chunk)) await once(response, 'drain', { signal });
    }
  }
  response.end();
}

export function openaiAdapter(config, token, usageReader) {
  const credential = headers => headers['x-codex-bridge-token'] && headers.authorization !== 'Bearer ' + token;
  return { provider: 'openai',
    resolve: slug => config.catalog.models.find(model => model.slug === slug?.replace(/^openai\//, '')),
    canRetry: headers => Boolean(credential(headers) && headers.authorization),
    run: async ({ request, history, record, trackOrigins, headers, response, controller, resetIdleTimeout, fallback, waitForLimit }) => {
      if (!credential(headers)) throw new RequestError('OpenAI requests require Codex authentication and the bridge token.', 401);
      return forwardOpenAI({ ...config, request, history, record: trackOrigins ? record : undefined,
        headers, response, signal: controller.signal, onActivity: resetIdleTimeout,
        onRateLimit: async ({ body, headers: limits }) => await fallback() || await waitForLimit({ provider: 'openai', label: request.model,
          resetAt: () => openaiResetAt({ usage: usageReader, body, headers: limits, requestHeaders: headers }) }) });
    } };
}
