import { randomUUID } from 'node:crypto';
import { validId } from './ledger.mjs';
import { fromResponses } from '../history.mjs';

const marker = nonce => '[codex-claude-bridge capture ' + nonce + ']';

export async function captureHistory({ threadId, expectedTurnId, call, url, token }) {
  if (!validId(threadId)) throw new Error('Invalid capture thread');
  if (expectedTurnId == null) return fromResponses([]);
  const nonce = randomUUID();
  const endpoint = new URL('/capture/' + threadId + '/' + nonce, url);
  const request = method => fetch(endpoint, { method, headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) });
  const registration = await request('PUT');
  if (!registration.ok) throw new Error('Could not register history capture');
  try {
    await call('thread/sample', { threadId, expectedTurnId, prompt: marker(nonce),
      responsesapiClientMetadata: { 'x-codex-bridge-capture': nonce } });
    const result = await request('GET');
    if (!result.ok) throw new Error('Codex did not send the requested history');
    return await result.json();
  } finally { await request('DELETE'); }
}

export function captureEndpoint(captures, path, method) {
  const [, , threadId, nonce, ...rest] = path.split('/');
  if (!validId(threadId) || !validId(nonce) || rest.length) return [400, {}];
  const entry = captures.get(nonce);
  if (method === 'PUT' && !entry) {
    const timer = setTimeout(() => captures.delete(nonce), 60000);
    timer.unref();
    captures.set(nonce, { threadId, timer });
    return [201, {}];
  }
  if (entry?.threadId !== threadId) return [404, {}];
  if (method === 'GET' && entry.history) return [200, entry.history];
  if (method === 'DELETE') {
    clearTimeout(entry.timer);
    captures.delete(nonce);
    return [200, {}];
  }
  return [409, {}];
}

export function capturedRequest(captures, request, headers) {
  const last = request.input?.at?.(-1);
  const prompt = last?.content?.[0]?.text;
  let metadata;
  try { metadata = JSON.parse(request.client_metadata?.['x-codex-turn-metadata'] ?? headers['x-codex-turn-metadata']); } catch {}
  const nonce = metadata?.['x-codex-bridge-capture'];
  if (!nonce && ![...captures.keys()].some(key => prompt === marker(key))) return;
  const entry = captures.get(nonce);
  if (!entry || entry.history || last?.role !== 'user' || last.content.length !== 1 || prompt !== marker(nonce)) throw new Error('Capture probe does not match the registered sample');
  return { entry, input: request.input.slice(0, -1) };
}
