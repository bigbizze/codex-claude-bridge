import { fromBinary } from '@bufbuild/protobuf';
import { stepSchema, stepTypes, statuses } from './descriptors.mjs';
import { unknownOutcome } from './import.mjs';

const text = value => [{ kind: 'text', text: value }];
// Media also covers files stored by reference and non-image types. Export only inline images.
const image = media => /^image\/[\w.+-]+$/i.test(media.mimeType) && media.inlineData.length
  ? [{ kind: 'image', url: 'data:' + media.mimeType.toLowerCase() + ';base64,' + Buffer.from(media.inlineData).toString('base64') }]
  : [];

export function fromAgyRows(rows) {
  const entries = [];
  const value = rows.map((row, index) => {
    const step = fromBinary(stepSchema, row.step_payload);
    if (step.type !== row.step_type || step.status !== row.status) throw new Error('Step header mismatch at ' + row.idx);
    if ((step.type === stepTypes.CORTEX_STEP_TYPE_USER_INPUT && !step.userInput) ||
      (step.type === stepTypes.CORTEX_STEP_TYPE_PLANNER_RESPONSE && !step.plannerResponse) ||
      (step.type === stepTypes.CORTEX_STEP_TYPE_GENERIC && !step.generic)) throw new Error('Missing step payload at ' + row.idx);
    let part = 0;
    const add = entry => entries.push({ id: 'agy:' + row.idx + ':' + part++, origin: [index], stepIndex: row.idx, status: step.status, ...entry });
    const artifact = () => add({ kind: 'artifact', provider: 'google', artifactType: step.type, status: step.status });
    if (step.type === stepTypes.CORTEX_STEP_TYPE_USER_INPUT && step.userInput) {
      const media = step.userInput.media.flatMap(image);
      // A step with only non-image media still needs content, or the history cannot be imported again.
      const omitted = step.userInput.media.length - media.length;
      const caption = step.userInput.userResponse || (media.length ? '' : omitted ? '[' + omitted + ' attachment(s) not shared with other models]' : '');
      const body = caption || !media.length ? text(caption) : [];
      add({ kind: 'message', role: 'user', content: [...body, ...media] });
    } else if (step.type === stepTypes.CORTEX_STEP_TYPE_PLANNER_RESPONSE && step.plannerResponse) {
      const { thinking, response, toolCalls } = step.plannerResponse;
      if (thinking) add({ kind: 'reasoning', summaries: [{ type: 'summary_text', text: thinking }],
        state: { provider: 'google', encoding: 'agy-steps', model: null, value: null } });
      if (response) add({ kind: 'message', role: 'assistant', content: text(response) });
      for (const call of toolCalls) add({ kind: 'tool_call', callId: call.id, name: call.name, namespace: null,
        arguments: { encoding: 'json', value: call.argumentsJson || '{}' } });
      if (!thinking && !response && !toolCalls.length) artifact();
    } else if (step.type === stepTypes.CORTEX_STEP_TYPE_GENERIC && step.metadata?.toolCall?.id) {
      const isError = step.status !== statuses.CORTEX_STEP_STATUS_DONE;
      const result = step.generic?.result;
      add({ kind: 'tool_result', toolKind: 'function', callId: step.metadata.toolCall.id, isError,
        content: text(result?.result || (isError ? unknownOutcome : '')),
        ...(result?.payload && { payload: { typeUrl: result.payload.typeUrl, bytes: Buffer.from(result.payload.value).toString('base64') } }) });
    } else artifact();
    const decoded = JSON.parse(JSON.stringify(step, (key, value) => key.startsWith('$') ? undefined :
      value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value));
    return { idx: row.idx, decoded, payload: Buffer.from(row.step_payload).toString('base64') };
  });
  return { version: 1, scope: 'request', source: { format: 'agy-steps', value }, entries };
}
