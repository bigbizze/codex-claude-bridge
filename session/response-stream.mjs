import { visibleMessage } from './refusals.mjs';

function mapOutput(response, visit) {
  if (!Array.isArray(response?.output)) return response;
  const output = response.output.map(visit);
  return output.some((item, index) => item !== response.output[index]) ? { ...response, output } : response;
}

export async function* trackedBody(result, record, onActivity) {
  if (!record || !result.ok) { yield* result.body; return; }
  const seen = new Set();
  const completed = item => {
    if (!item || typeof item !== 'object') return item;
    if (!seen.has(item.id) || !item.id) record(item);
    seen.add(item.id);
    return visibleMessage(item);
  };
  const contentType = result.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const body = await result.text();
    let response;
    try { response = JSON.parse(body); } catch { yield body; return; }
    const mapped = mapOutput(response, completed);
    yield mapped === response ? body : JSON.stringify(mapped);
    return;
  }
  if (!contentType.includes('text/event-stream')) { yield* result.body; return; }
  function frame(raw) {
    const lines = raw.split(/\r?\n/);
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    let event;
    try { event = JSON.parse(data); } catch { return raw; }
    if (!event || typeof event.type !== 'string') return raw;
    let mapped = event;
    if (event.type === 'response.output_item.done' || event.type === 'response.output_item.added') {
      const item = event.type.endsWith('.done') ? completed(event.item) : visibleMessage(event.item);
      if (item !== event.item) mapped = { ...event, item };
    } else if (event.part?.type === 'refusal') {
      mapped = { ...event, part: { type: 'output_text', text: event.part.refusal, annotations: [] } };
    } else if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') {
      const { refusal, ...fields } = event;
      mapped = { ...fields, type: event.type.replace('.refusal.', '.output_text.'), ...(refusal === undefined ? {} : { text: refusal }) };
    } else if (['response.completed','response.incomplete'].includes(event.type)) {
      const response = mapOutput(event.response, completed);
      if (response !== event.response) mapped = { ...event, response };
    }
    if (mapped === event) return raw;
    return lines.filter(line => line && !line.startsWith('data:') && !line.startsWith('event:'))
      .concat('event: ' + mapped.type, 'data: ' + JSON.stringify(mapped), '', '').join('\n');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of result.body) {
    onActivity();
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = /\r?\n\r?\n/.exec(buffer))) {
      const length = end.index + end[0].length;
      yield frame(buffer.slice(0, length));
      buffer = buffer.slice(length);
    }
  }
  buffer += decoder.decode();
  if (buffer) yield frame(buffer);
}
