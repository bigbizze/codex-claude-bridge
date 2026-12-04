import { randomUUID } from 'node:crypto';

export function askQuestion(pending, send, threadId, turnId, signal, itemId, question, choices) {
  if (signal.aborted) return;
  const id = 'bridge-question-' + randomUUID();
  return new Promise(resolve => {
    const abort = () => finish();
    function finish(answer) {
      pending.delete(id);
      signal.removeEventListener('abort', abort);
      send({ method: 'serverRequest/resolved', params: { threadId, requestId: id } });
      resolve(choices.includes(answer) ? answer : undefined);
    }
    pending.set(id, finish);
    signal.addEventListener('abort', abort, { once: true });
    send({ id, method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId, isBlocking: true,
      questions: [{ id: 'choice', header: 'Antigravity', question, isOther: false, isSecret: false,
        options: choices.map(label => ({ label, description: label })) }] } });
  });
}

export function answerQuestion(pending, message) {
  if (message.method || typeof message.id !== 'string' || !message.id.startsWith('bridge-question-')) return false;
  pending.get(message.id)?.(message.result?.answers?.choice?.answers?.[0]);
  return true;
}
