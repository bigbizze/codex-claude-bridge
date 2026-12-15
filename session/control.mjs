import { once } from 'node:events';
import WebSocket from 'ws';

// The service owns this subscription until it finishes writing the Gemini turn.
export async function openRunWriter(nativePath, threadId) {
  const socket = new WebSocket('ws+unix://' + nativePath + ':/', { handshakeTimeout: 10000 });
  const pending = new Map();
  let sequence = 0;
  function disconnect() {
    for (const { reject } of pending.values()) reject(new Error('Native history writer disconnected'));
    pending.clear();
  }
  socket.on('error', disconnect);
  socket.once('close', disconnect);
  socket.on('message', data => {
    const message = JSON.parse(data);
    if (message.method || message.id === undefined) return;
    const request = pending.get(message.id);
    if (message.error) request?.reject(Object.assign(new Error(message.error.message), { code: message.error.code, data: message.error.data }));
    else request?.resolve(message.result);
  });
  async function call(method, params) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Native history writer disconnected');
    const id = ++sequence;
    const request = Promise.withResolvers();
    pending.set(id, request);
    const timer = setTimeout(() => {
      request.reject(new Error('Native history writer timed out on ' + method));
      socket.terminate();
    }, 30000);
    try {
      socket.send(JSON.stringify({ id, method, params }));
      return await request.promise;
    } finally { clearTimeout(timer); pending.delete(id); }
  }
  try {
    await once(socket, 'open');
    await call('initialize', { clientInfo: { name: 'bridge-writer', version: '1' }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized' }));
    await call('thread/resume', { threadId, excludeTurns: true });
    return { call, close: () => socket.close() };
  } catch (error) { socket.terminate(); throw error; }
}

export function sharedGeminiRuntime(nativePath, { detachGraceMs = 30000 } = {}) {
  const running = new Map(), threads = new Map(), writers = new Map(), subscribers = new Map();
  const requests = new Map(), streams = new Map(), starting = new Set(), activatingGoals = new Set();
  const pendingAttaches = new Map(), detachTimers = new Map();
  function clearDetachTimer(id) {
    const timer = detachTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    detachTimers.delete(id);
  }
  function syncDetachTimer(id) {
    const active = running.get(id);
    if (!active?.isGoal || subscribers.get(id)?.size || (pendingAttaches.get(id) ?? 0) > 0) {
      clearDetachTimer(id);
      return;
    }
    if (detachTimers.has(id)) return;
    const turnId = active.id;
    const timer = setTimeout(() => {
      detachTimers.delete(id);
      const live = running.get(id);
      if (live?.isGoal && live.id === turnId && !(subscribers.get(id)?.size) && !(pendingAttaches.get(id) ?? 0)) {
        live.controller.abort(new Error('Gemini goal paused after all clients detached.'));
      }
    }, detachGraceMs);
    timer.unref?.();
    detachTimers.set(id, timer);
  }
  function release(id) {
    if (pending.has(id) || subscribers.get(id)?.size || running.has(id) || starting.has(id) ||
        activatingGoals.has(id) || (pendingAttaches.get(id) ?? 0) > 0) return;
    clearDetachTimer(id);
    writers.get(id)?.();
    writers.delete(id);
    threads.delete(id);
    subscribers.delete(id);
  }
  function publish(message) {
    const id = message.params.threadId;
    if (message.method === 'turn/started') streams.set(id, []);
    if (message.method === 'turn/completed') { streams.delete(id); clearDetachTimer(id); }
    else if (message.method === 'turn/started' || message.method.startsWith('item/') && message.id === undefined) {
      streams.get(id)?.push(message);
    }
    if (message.id !== undefined) requests.set(message.id, message);
    if (message.method === 'serverRequest/resolved') requests.delete(message.params.requestId);
    for (const send of subscribers.get(id) ?? []) send(message);
  }
  const pending = new Map();
  let closing = false;
  return { get closing() { return closing; }, starting, activatingGoals, running, threads, writers, questions: new Map(), pending, requests,
    openWriter: id => openRunWriter(nativePath, id), release, publish, syncDetachTimer,
    subscribe(id, send) {
      if (!subscribers.has(id)) subscribers.set(id, new Set());
      subscribers.get(id).add(send);
      syncDetachTimer(id);
    },
    stageAttach(id, send) {
      if (subscribers.get(id)?.has(send)) return;
      pendingAttaches.set(id, (pendingAttaches.get(id) ?? 0) + 1);
      syncDetachTimer(id);
      // Record changes during the async history read. Deliver them after the resume reply.
      const messages = [...(streams.get(id) ?? []), ...[...requests.values()].filter(m => m.params.threadId === id)];
      const buffer = message => messages.push(message);
      if (!subscribers.has(id)) subscribers.set(id, new Set());
      subscribers.get(id).add(buffer);
      let finished = false;
      return deliver => {
        if (finished) return;
        finished = true;
        subscribers.get(id)?.delete(buffer);
        const remaining = (pendingAttaches.get(id) ?? 1) - 1;
        if (remaining > 0) pendingAttaches.set(id, remaining); else pendingAttaches.delete(id);
        if (deliver) for (const message of messages) send(message);
        syncDetachTimer(id);
        release(id);
      };
    },
    detach(id, send) { subscribers.get(id)?.delete(send); syncDetachTimer(id); release(id); },
    async close() {
      closing = true;
      for (const timer of detachTimers.values()) clearTimeout(timer);
      detachTimers.clear();
      for (const { controller } of running.values()) controller.abort();
      await Promise.allSettled([...running.values()].map(run => run.done));
      await Promise.allSettled(pending.values());
      for (const releaseWriter of writers.values()) releaseWriter();
      writers.clear();
    },
  };
}
