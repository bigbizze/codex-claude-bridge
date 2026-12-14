import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accountUsageOffset,
  buildGoalPauseNote,
  buildGoalPrompt,
  classifyGoalEnd,
  createGoalMonitor,
  formatGoalDuration,
  parseGoalMarkers,
  planInjectBatches,
  projectGoal,
  resetGoalStepOnSteer,
  stripCodeForMarkers,
  trackGoalUpdate,
} from './session/gemini-goal.mjs';
import { toInjectItems } from './adapters/codex/project.mjs';

test('buildGoalPrompt preserves $vars, paths, and multiline objectives verbatim for new and resumed goals', () => {
  const objective = 'Fix $HOME/app/foo.mjs\nStep 2: verify $PATH';
  const note = '\n\nRun commands in the foreground and wait for them to finish. Background commands stop when this turn ends.';
  const fresh = buildGoalPrompt(objective, { resume: false });
  assert.equal(fresh.acpText, '/goal ' + objective + note);
  assert.equal(fresh.displayText, '/goal ' + objective);

  const resumed = buildGoalPrompt(objective, { resume: true });
  assert.equal(resumed.acpText, '/goal Continue working toward the active thread goal:\n\n' + objective + note);
  assert.equal(resumed.displayText, '/goal resume');
});

test('trackGoalUpdate ignores pre-output usage_update and enforces cumulative tokenBudget on post-output updates', () => {
  let m = createGoalMonitor(800, 1000);
  // Pre-output replayed context size from session/load must be ignored.
  let step = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 5000 });
  assert.equal(step.cancelReason, null);
  assert.equal(step.checkpoint, false);
  assert.equal(step.monitor.liveTokens, 0);

  // First output enables usage tracking.
  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } });
  assert.equal(step.monitor.sawOutput, true);

  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'usage_update', used: 150 });
  assert.equal(step.cancelReason, null);
  assert.equal(step.checkpoint, true);
  assert.equal(step.monitor.liveTokens, 150);

  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'usage_update', used: 50 });
  assert.equal(step.cancelReason, 'budgetLimited');
  assert.equal(step.checkpoint, true);
  assert.equal(step.monitor.liveTokens, 200);
});

test('trackGoalUpdate catches Verification Required on chunk 1 and split chunks without usage_update', () => {
  const m = createGoalMonitor();
  const single = trackGoalUpdate(m, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '⚠️ Verification Required' },
  });
  assert.equal(single.cancelReason, 'verificationRequired');

  let split = trackGoalUpdate(m, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '⚠ ' },
  });
  assert.equal(split.cancelReason, null);
  split = trackGoalUpdate(split.monitor, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Verification Required' },
  });
  assert.equal(split.cancelReason, 'verificationRequired');
});

test('trackGoalUpdate trips zero-usage repeated-text breaker only on multi-word chunks and ignores normal token deltas', () => {
  let m = createGoalMonitor();
  // Normal streamed punctuation/code token deltas and whitespace must NOT trigger noProgress.
  for (const text of ['`', '`', '`', '.', '.', '.', '|', '   ', '|', '   ', '|']) {
    const step = trackGoalUpdate(m, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    assert.equal(step.cancelReason, null);
    m = step.monitor;
  }

  // Repeated multi-word synthetic chunks reset on thought chunk or completed tool, and trip at 3.
  const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Access denied' } };
  let step = trackGoalUpdate(m, chunk);
  assert.equal(step.cancelReason, null);
  step = trackGoalUpdate(step.monitor, chunk);
  assert.equal(step.cancelReason, null);
  // Thought chunk resets zero-usage counter.
  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
  assert.equal(step.monitor.identicalZeroUsageChunks, 0);

  step = trackGoalUpdate(step.monitor, chunk);
  step = trackGoalUpdate(step.monitor, chunk);
  // Completed tool resets zero-usage counter.
  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
  assert.equal(step.monitor.identicalZeroUsageChunks, 0);

  step = trackGoalUpdate(step.monitor, chunk);
  step = trackGoalUpdate(step.monitor, chunk);
  assert.equal(step.cancelReason, null);
  step = trackGoalUpdate(step.monitor, chunk);
  assert.equal(step.cancelReason, 'noProgress');
});

test('trackGoalUpdate defers idle checks for pending tools, counts failed tools, and respects completion markers', () => {
  let m = createGoalMonitor();
  // Step 1: idle text + usage
  m = trackGoalUpdate(m, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'thinking' } }).monitor;
  m = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 }).monitor;
  assert.equal(m.idleSteps, 1);

  // Step 2: idle text + usage
  m = trackGoalUpdate(m, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still thinking' } }).monitor;
  m = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 }).monitor;
  assert.equal(m.idleSteps, 2);

  // Step 3: tool_call started (pending) before usage_update must NOT abort prematurely.
  m = trackGoalUpdate(m, { sessionUpdate: 'tool_call', toolCallId: 't1', status: 'in_progress' }).monitor;
  let step = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 });
  assert.equal(step.cancelReason, null);
  assert.equal(step.monitor.deferredIdleCheck, true);

  // Tool completes -> resets idleSteps and deferredIdleCheck without leaking sawCompletedTool into next step.
  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
  assert.equal(step.cancelReason, null);
  assert.equal(step.monitor.idleSteps, 0);
  assert.equal(step.monitor.deferredIdleCheck, false);
  assert.equal(step.monitor.sawCompletedTool, false);

  // Immediately after deferred completion, exactly 2 idle steps + 1 deferred failed tool triggers noProgress (no 4-step leak).
  m = step.monitor;
  m = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 }).monitor; // idle 1
  assert.equal(m.idleSteps, 1);
  m = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 }).monitor; // idle 2
  assert.equal(m.idleSteps, 2);
  m = trackGoalUpdate(m, { sessionUpdate: 'tool_call', toolCallId: 't2', status: 'in_progress' }).monitor;
  step = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 });
  assert.equal(step.cancelReason, null);
  step = trackGoalUpdate(step.monitor, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' });
  assert.equal(step.cancelReason, 'noProgress');

  // Parallel tool calls: t1 completes before usage_update while t2 completes after usage_update.
  // t2's late completion must NOT leak sawCompletedTool into the next step.
  let m3 = createGoalMonitor();
  m3 = trackGoalUpdate(m3, { sessionUpdate: 'tool_call', toolCallId: 'p1', status: 'in_progress' }).monitor;
  m3 = trackGoalUpdate(m3, { sessionUpdate: 'tool_call', toolCallId: 'p2', status: 'in_progress' }).monitor;
  m3 = trackGoalUpdate(m3, { sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: 'completed' }).monitor;
  m3 = trackGoalUpdate(m3, { sessionUpdate: 'usage_update', used: 10 }).monitor;
  m3 = trackGoalUpdate(m3, { sessionUpdate: 'tool_call_update', toolCallId: 'p2', status: 'completed' }).monitor;
  assert.equal(m3.sawCompletedTool, false);
  m3 = trackGoalUpdate(m3, { sessionUpdate: 'usage_update', used: 10 }).monitor;
  assert.equal(m3.idleSteps, 1);

  // Step 3 with <!-- GOAL_COMPLETE --> in stepText does NOT trigger noProgress.
  let m2 = createGoalMonitor();
  m2 = trackGoalUpdate(m2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step 1' } }).monitor;
  m2 = trackGoalUpdate(m2, { sessionUpdate: 'usage_update', used: 10 }).monitor;
  m2 = trackGoalUpdate(m2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step 2' } }).monitor;
  m2 = trackGoalUpdate(m2, { sessionUpdate: 'usage_update', used: 10 }).monitor;
  m2 = trackGoalUpdate(m2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All done <!-- GOAL_COMPLETE -->' } }).monitor;
  step = trackGoalUpdate(m2, { sessionUpdate: 'usage_update', used: 10 });
  assert.equal(step.cancelReason, null);
});

test('trackGoalUpdate counts tool_call with immediate completed status as tool progress', () => {
  let m = createGoalMonitor();
  m = trackGoalUpdate(m, { sessionUpdate: 'tool_call', toolCallId: 't1', status: 'completed' }).monitor;
  assert.equal(m.sawCompletedTool, true);
  assert.equal(m.pendingToolIds.length, 0);
  const step = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 10 });
  assert.equal(step.monitor.idleSteps, 0);
});

test('classifyGoalEnd handles markers, code spans, tool items, budget, quota, and guardrails', () => {
  const completedTurn = text => ({
    id: 't1',
    status: 'completed',
    durationMs: 2600,
    items: [{ type: 'agentMessage', text }],
  });

  // Inline and standalone markers -> clean exit (dirtySegment: false).
  assert.deepEqual(
    classifyGoalEnd(completedTurn('Summary <!-- GOAL_COMPLETE -->'), { stopReason: 'end_turn', usage: { totalTokens: 100 } }),
    { status: 'complete', dirtySegment: false, tokensDelta: 100, durationSeconds: 3, warning: null },
  );
  assert.deepEqual(
    classifyGoalEnd(completedTurn('Stopping.\n<!-- GOAL_CANCELLED -->'), { stopReason: 'end_turn', usage: { totalTokens: 40 } }),
    { status: 'paused', dirtySegment: false, tokensDelta: 40, durationSeconds: 3, warning: null },
  );

  // Markers inside fenced (3+ backticks/tildes, unclosed, longer closing fence, inline fence mention)
  // or multi-backtick / multi-line inline code are ignored -> fail-closed paused + dirtySegment: true.
  for (const text of [
    'Use `<!-- GOAL_COMPLETE -->` when done.',
    'Use ``<!-- GOAL_COMPLETE -->`` when done.',
    'Use `` `<!-- GOAL_COMPLETE -->` `` when done.',
    'Span across\n`line 1\n<!-- GOAL_COMPLETE -->`',
    '```html\n<!-- GOAL_COMPLETE -->\n```',
    '```html\n<!-- GOAL_COMPLETE -->\n`````',
    '```html\n<!-- GOAL_COMPLETE -->',
    '````md\n```\n<!-- GOAL_COMPLETE -->\n```\n````',
    'Fences can use `~~~`:\n~~~html\n<!-- GOAL_COMPLETE -->\n~~~',
    'We ignore `` ``` `` blocks:\n```html\n<!-- GOAL_COMPLETE -->\n```',
    '~~~\n<!-- GOAL_CANCELLED -->\n~~~',
  ]) {
    assert.equal(parseGoalMarkers(text).complete, false);
    assert.equal(parseGoalMarkers(text).cancelled, false);
    const out = classifyGoalEnd(completedTurn(text), { stopReason: 'end_turn' });
    assert.equal(out.status, 'paused');
    assert.equal(out.dirtySegment, true);
  }
  // A genuine marker between two ~~~ blocks that contain triple-backticks must remain intact.
  const betweenFences = '~~~\n```\n~~~\nAll done <!-- GOAL_COMPLETE -->\n~~~\n```\n~~~';
  assert.equal(parseGoalMarkers(betweenFences).complete, true);
  assert.equal(stripCodeForMarkers('ok `code` end'), 'ok  end');

  // Final item is dynamicToolCall -> ignored, fail-closed.
  const toolLast = {
    id: 't1',
    status: 'completed',
    durationMs: 1000,
    items: [
      { type: 'agentMessage', text: '<!-- GOAL_COMPLETE -->' },
      { type: 'dynamicToolCall', tool: 'run_command' },
    ],
  };
  const toolRes = classifyGoalEnd(toolLast, { stopReason: 'end_turn' });
  assert.equal(toolRes.status, 'paused');
  assert.equal(toolRes.dirtySegment, true);

  // Cumulative budget enforcement overrides end_turn/complete.
  const budgetRes = classifyGoalEnd(completedTurn('<!-- GOAL_COMPLETE -->'), {
    stopReason: 'end_turn',
    usage: { totalTokens: 250 },
    baseTokensUsed: 800,
    tokenBudget: 1000,
  });
  assert.equal(budgetRes.status, 'budgetLimited');
  assert.equal(budgetRes.dirtySegment, true);

  // Quota error -> usageLimited.
  const quotaErr = Object.assign(new Error('ACP failed'), { data: { reason: 'STOP_REASON_QUOTA_EXHAUSTED' } });
  const quotaRes = classifyGoalEnd({ id: 't1', status: 'failed', durationMs: 500, items: [] }, { error: quotaErr });
  assert.equal(quotaRes.status, 'usageLimited');
  assert.equal(quotaRes.dirtySegment, true);

  // Guardrail cancel reasons -> paused with warning.
  const noProg = classifyGoalEnd({ id: 't1', status: 'interrupted', durationMs: 500, items: [] }, { cancelReason: 'noProgress' });
  assert.equal(noProg.status, 'paused');
  assert.equal(noProg.dirtySegment, true);
  assert.match(noProg.warning, /no tool progress/);

  const verReq = classifyGoalEnd({ id: 't1', status: 'interrupted', durationMs: 500, items: [] }, { cancelReason: 'verificationRequired' });
  assert.equal(verReq.status, 'paused');
  assert.equal(verReq.dirtySegment, true);
  assert.match(verReq.warning, /Verification Required/);

  const idleOut = classifyGoalEnd({ id: 't1', status: 'completed', durationMs: 500, items: [] }, { cancelReason: 'idleTimeout' });
  assert.equal(idleOut.status, 'paused');
  assert.equal(idleOut.dirtySegment, true);
  assert.equal(idleOut.warning, 'Gemini goal paused: no output after a check-in prompt. Use /goal resume to continue.');

  const userInt = classifyGoalEnd(
    { id: 't1', status: 'interrupted', durationMs: 12000, items: [] },
    { cancelReason: 'userInterrupt', usage: { totalTokens: 250 }, baseTokensUsed: 400, baseTimeUsedSeconds: 63 },
  );
  assert.equal(userInt.status, 'paused');
  assert.equal(userInt.dirtySegment, true);
  assert.equal(userInt.warning, 'Gemini goal paused (650 tokens, 1m15s). Use /goal resume to continue.');

  assert.equal(formatGoalDuration(0), '0m00s');
  assert.equal(formatGoalDuration(65), '1m05s');
  const longObjective = 'A'.repeat(230);
  assert.equal(
    buildGoalPauseNote({ objective: longObjective }, { tokensUsed: 900, timeUsedSeconds: 125 }),
    `Goal state: a Gemini goal on this thread is paused. Objective: ${'A'.repeat(200)}. Gemini used 900 tokens over 2m05s. The get_goal tool shows 0 usage because Codex does not store Gemini usage. Use /goal resume to continue the goal.`,
  );
});

test('projectGoal and accountUsageOffset enforce createdAt scoping, idempotency, and Unix-second updatedAt', () => {
  const codexGoal = {
    objective: 'Ship it',
    status: 'paused',
    tokensUsed: 100,
    timeUsedSeconds: 10,
    createdAt: 1700000000,
    updatedAt: 1700000010,
  };
  const offset = accountUsageOffset(null, 1700000000, 'turn-1', 250, 15);
  assert.deepEqual(offset, { createdAt: 1700000000, tokensUsed: 250, timeUsedSeconds: 15, lastAccountedTurnId: 'turn-1' });
  // Idempotent on same turnId.
  assert.deepEqual(accountUsageOffset(offset, 1700000000, 'turn-1', 999, 99), offset);

  const run = { turnId: 'turn-2', startedAt: 1700000020000, liveTokens: 50, codexCreatedAt: 1700000000, pendingStatus: null };
  const live = projectGoal(codexGoal, run, offset, 1700000032500);
  assert.equal(live.status, 'active');
  assert.equal(live.tokensUsed, 400);
  assert.equal(live.timeUsedSeconds, 37);
  assert.equal(live.updatedAt, 1700000032); // Unix seconds, not ms

  // Ignore goalRun when pendingStatus is set (prevents reverting terminal update back to active).
  const finalizing = projectGoal({ ...codexGoal, status: 'complete' }, { ...run, pendingStatus: 'complete' }, offset, 1700000035000);
  assert.equal(finalizing.status, 'complete');
  assert.equal(finalizing.tokensUsed, 350);

  // Ignore goalRun when already accounted into usageOffset (prevents double-count).
  const accountedOffset = accountUsageOffset(offset, 1700000000, 'turn-2', 50, 12);
  const noDoubleCount = projectGoal({ ...codexGoal, status: 'paused' }, run, accountedOffset, 1700000035000);
  assert.equal(noDoubleCount.status, 'paused');
  assert.equal(noDoubleCount.tokensUsed, 400);

  // Ignore goalRun and usageOffset on createdAt mismatch.
  const newerGoal = { ...codexGoal, createdAt: 1700009999 };
  assert.equal(projectGoal(newerGoal, run, offset, 1700009999000), newerGoal);

  // Zero codexCreatedAt during initial activation applies to first reply.
  const activating = projectGoal(newerGoal, { ...run, codexCreatedAt: 0 }, offset, 1700009999000);
  assert.equal(activating.status, 'active');
  assert.equal(activating.tokensUsed, 150);
});

test('planInjectBatches keeps answered call/result pairs together, splits unanswered calls, and allows oversized units', () => {
  const user = (stepIndex, text) => ({ kind: 'message', role: 'user', stepIndex, content: [{ kind: 'text', text }] });
  const assistant = (stepIndex, text) => ({ kind: 'message', role: 'assistant', stepIndex, content: [{ kind: 'text', text }] });
  const call = (stepIndex, callId) => ({ kind: 'tool_call', stepIndex, callId, name: 'read_file', arguments: { encoding: 'json', value: '{}' } });
  const result = (stepIndex, callId, text = 'ok') => ({ kind: 'tool_result', stepIndex, callId, content: [{ kind: 'text', text }] });

  const entries = [
    user(0, 'start'),
    call(1, 'c1'),
    result(2, 'c1', 'content-1'),
    call(3, 'c2-unanswered'),
    assistant(4, 'done'),
  ];
  const project = batch => toInjectItems({ version: 1, scope: 'request', source: { format: 'agy-steps', value: [] }, entries: batch });
  const batches = planInjectBatches(0, 5, entries, project, { maxItems: 1, maxBytes: 1024 * 1024 });
  assert.equal(batches.length, 4);
  // Batch 0: step 0 (user, 1 item)
  assert.deepEqual([batches[0].start, batches[0].end, batches[0].final], [0, 1, false]);
  // Batch 1: steps 1-2 kept together (call c1 + result c1 projected as 1 assistant text message)
  assert.deepEqual([batches[1].start, batches[1].end, batches[1].final], [1, 3, false]);
  assert.deepEqual(batches[1].items.map(i => [i.type, i.role]), [['message', 'assistant']]);
  assert.match(batches[1].items[0].content[0].text, /Result \(ok\): content-1/);
  // Batch 2: step 3 (unanswered call c2 projected as 1 assistant text message with unknownOutcome)
  assert.deepEqual([batches[2].start, batches[2].end, batches[2].final], [3, 4, false]);
  assert.match(batches[2].items[0].content[0].text, /Result \(failed\): The tool outcome is unknown\./);
  // Batch 3: step 4 (assistant, 1 item) -- split after unanswered call succeeded
  assert.deepEqual([batches[3].start, batches[3].end, batches[3].final], [4, 5, true]);

  // Oversized single call+result pair forms its own batch without throwing.
  const big = [user(0, 'hi'), call(1, 'big'), result(2, 'big', 'x'.repeat(2000))];
  const bigBatches = planInjectBatches(0, 3, big, project, { maxItems: 200, maxBytes: 500 });
  assert.equal(bigBatches.length, 2);
  assert.deepEqual([bigBatches[0].start, bigBatches[0].end, bigBatches[0].final], [0, 1, false]);
  assert.deepEqual([bigBatches[1].start, bigBatches[1].end, bigBatches[1].final], [1, 3, true]);
});

test('classifyGoalEnd explains a goal that stopped to ask a question', () => {
  const turn = { id: 't1', status: 'completed', durationMs: 1000, items: [
    { type: 'dynamicToolCall', tool: 'ask_question', status: 'failed' },
    { type: 'agentMessage', text: 'Red or blue?' }] };
  const out = classifyGoalEnd(turn, { stopReason: 'end_turn' });
  assert.equal(out.status, 'paused');
  assert.match(out.warning, /asked a question/);
  assert.equal(classifyGoalEnd(turn, { stopReason: 'max_tokens' }).warning, null);
  const completedAsk = { ...turn, items: [{ type: 'dynamicToolCall', tool: 'ask_question', status: 'completed' }, turn.items[1]] };
  assert.equal(classifyGoalEnd(completedAsk, { stopReason: 'end_turn' }).warning, null);
});

test('resetGoalStepOnSteer and classifyGoalEnd preserve liveTokens across steered prompts', () => {
  let m = createGoalMonitor(200, 1000);
  m = trackGoalUpdate(m, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'idle step' } }).monitor;
  m = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 100 }).monitor;
  m = trackGoalUpdate(m, { sessionUpdate: 'tool_call', toolCallId: 't1', status: 'in_progress' }).monitor;
  m = trackGoalUpdate(m, { sessionUpdate: 'usage_update', used: 50 }).monitor;
  assert.equal(m.idleSteps, 1);
  assert.equal(m.deferredIdleCheck, true);
  assert.equal(m.liveTokens, 150);

  const reset = resetGoalStepOnSteer(m);
  assert.deepEqual(reset, {
    baseTokensUsed: 200,
    tokenBudget: 1000,
    sawOutput: true,
    stepText: '',
    lastChunk: '',
    identicalZeroUsageChunks: 0,
    pendingToolIds: [],
    deferredToolIds: [],
    sawCompletedTool: false,
    deferredIdleCheck: false,
    idleSteps: 0,
    liveTokens: 150,
  });

  // Subsequent prompt's first usage_update before any chunk is counted because sawOutput stays true.
  const next = trackGoalUpdate(reset, { sessionUpdate: 'usage_update', used: 75 });
  assert.equal(next.monitor.liveTokens, 225);

  // Prompt 1's partial usage must not mask higher Prompt 2 liveTokens when Prompt 2 fails.
  const failed = classifyGoalEnd(
    { id: 't1', status: 'failed', durationMs: 2000, items: [] },
    { usage: { totalTokens: 100 }, liveTokens: 250, baseTokensUsed: 800, tokenBudget: 1000, error: new Error('acp failed') },
  );
  assert.equal(failed.tokensDelta, 250);
  assert.equal(failed.status, 'budgetLimited');
});
