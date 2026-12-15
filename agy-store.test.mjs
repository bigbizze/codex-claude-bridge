import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import schema from './adapters/agy/schema.json' with { type: 'json' };
import { databasePath, snapshot, readRows, writeConversation } from './adapters/agy/store.mjs';
import { fromAgyRows } from './adapters/agy/export.mjs';
import { planImport } from './adapters/agy/import.mjs';
import { acpCheck } from './adapters/agy/acp-check.mjs';
import { verifyInstallation, exportConversation, importConversation } from './adapters/agy/guard.mjs';
import { toBinary, create } from '@bufbuild/protobuf';
import { stepSchema, stepTypes, statuses } from './adapters/agy/descriptors.mjs';

const history = entries => ({ version: 1, scope: 'request', entries });
const message = (role, text) => ({ kind: 'message', role, content: [{ kind: 'text', text }] });
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-store-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a snapshot sees committed WAL steps and rejects a changed schema', async t => {
  const home = workspace(t);
  const template = join(home, 'template');
  const db = new DatabaseSync(template);
  for (const type of ['table', 'index']) {
    for (const item of schema.objects.filter(item => item.type === type && item.sql)) db.exec(item.sql);
  }
  db.exec('PRAGMA user_version=1');
  db.prepare('INSERT INTO trajectory_meta(trajectory_id,cascade_id) VALUES(?,?)').run(randomUUID(), randomUUID());
  db.close();
  const id = randomUUID();
  const plan = planImport(history([message('user','first'), message('assistant','second')]));
  writeConversation(home, template, plan.steps, id);
  const file = databasePath(home, id);
  const original = readFileSync(file);
  assert.throws(() => writeConversation(home, template, [], id), { code: 'EEXIST' });
  assert.deepEqual(readFileSync(file), original);
  const writer = new DatabaseSync(file);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    writer.exec('INSERT INTO steps(idx,step_type,status,step_payload) SELECT 2,step_type,status,step_payload FROM steps WHERE idx=0');
    const copy = join(home, 'copy');
    await snapshot(file, copy);
    const tail = fromAgyRows(readRows(copy, id, 2));
    assert.deepEqual(tail.entries.map(e => [e.id, e.content[0].text]), [['agy:2:0','first']]);
    assert.throws(() => readRows(copy, id, 4), /exceeds/);
    writer.exec('ALTER TABLE steps ADD COLUMN unexpected INTEGER');
    await assert.rejects(snapshot(file, join(home,'changed')), /schema mismatch/);
  } finally { writer.close(); }
});

test('Gemini import retains same-provider refusals and the ordinary text of mixed replies', () => {
  const refusal = { kind: 'refusal', text: 'declined' };
  const mixed = { ...message('assistant', 'visible'), refusal: { provider: 'openai' } };
  mixed.content.push(refusal);
  const own = { ...mixed, content: [refusal], refusal: { provider: 'google' } };
  const foreign = { ...mixed, content: [refusal] };
  const input = history([foreign, mixed, own]);
  assert.deepEqual(planImport(input).steps.map(step => step.plannerResponse.response), ['visible','declined']);
  assert.equal(mixed.content.length, 2);
  const screenshot = message('user', 'look ');
  screenshot.content.push({ kind: 'image', url: 'data:image/png;base64,AA==' });
  const { userInput } = planImport(history([screenshot])).steps[0];
  assert.equal(userInput.userResponse, 'look ');
  assert.deepEqual(userInput.media.map(media => [media.mimeType, media.inlineData.toString('base64')]), [['image/png', 'AA==']]);
  assert.throws(() => planImport(history([{ ...mixed, content: [{ kind: 'image', url: 'data:image/png;base64,AA==' }, refusal] }])), /requires text/);
  assert.throws(() => planImport(history([{ ...mixed, content: [{ kind: 'opaque' }, refusal] }])), /requires text/);
});

test('planImport projects goal_objective, agent_message, failed run_command replay text, and fromAgyRows defaults empty argumentsJson', () => {
  const plan = planImport(history([
    { kind: 'goal_objective', content: [{ kind: 'text', text: 'Ship the fix' }] },
    { kind: 'agent_message', content: [{ kind: 'text', text: 'Subagent note' }] },
    { kind: 'tool_call', callId: 'c1', name: 'run_command', arguments: { encoding: 'json', value: '{"CommandLine":"false"}' } },
    { kind: 'tool_result', callId: 'c1', isError: true, content: [{ kind: 'text', text: 'exit code 1' }] },
  ]));
  assert.equal(plan.steps[0].userInput.userResponse, 'Goal objective update:\nShip the fix');
  assert.equal(plan.steps[1].userInput.userResponse, 'Subagent note');
  const failedReplay = plan.replay.find(e => e.kind === 'tool' && e.id === 'c1');
  assert.equal(failedReplay.status, 'failed');
  assert.equal(failedReplay.text, 'exit code 1');

  const step = create(stepSchema, {
    type: stepTypes.CORTEX_STEP_TYPE_PLANNER_RESPONSE,
    status: statuses.CORTEX_STEP_STATUS_DONE,
    plannerResponse: { toolCalls: [{ id: 'c2', name: 'read_file', argumentsJson: '' }] },
  });
  const exported = fromAgyRows([{ idx: 0, step_type: step.type, status: step.status, step_payload: toBinary(stepSchema, step) }]);
  assert.equal(exported.entries[0].arguments.value, '{}');
});

test('planImport replaces image parts in tool_result with a text placeholder while still rejecting unknown parts', () => {
  const image = { kind: 'image', url: 'data:image/png;base64,AA==' };
  const plan = planImport(history([
    { kind: 'tool_call', callId: 'c1', name: 'browser_take_screenshot', arguments: { encoding: 'json', value: '{}' } },
    { kind: 'tool_result', callId: 'c1', isError: false, content: [{ kind: 'text', text: 'Screenshot taken' }, image] },
    { kind: 'tool_call', callId: 'c2', name: 'browser_take_screenshot', arguments: { encoding: 'json', value: '{}' } },
    { kind: 'tool_result', callId: 'c2', isError: false, content: [image] },
  ]));
  assert.equal(plan.steps[1].generic.result.result, 'Screenshot taken\n[image omitted]');
  assert.equal(plan.replay[0].text, 'Screenshot taken\n[image omitted]');
  assert.equal(plan.steps[3].generic.result.result, '[image omitted]');
  assert.equal(plan.replay[1].text, '[image omitted]');

  assert.throws(() => planImport(history([
    { kind: 'tool_call', callId: 'c3', name: 'browser_take_screenshot', arguments: { encoding: 'json', value: '{}' } },
    { kind: 'tool_result', callId: 'c3', isError: false, content: [image, { kind: 'opaque' }] },
  ])), /requires text/);
});

test('acpCheck preserves ACP error code/data and buffers pre-reply session/update for waitUpdate', { timeout: 4000 }, async t => {
  const cwd = workspace(t);
  const binary = join(cwd, 'fake-agy-updates');
  const source = `#!/usr/bin/env node
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method, id} = JSON.parse(line);
      if (method === 'initialize') {
        console.log(JSON.stringify({id, result:{protocolVersion:1, agentCapabilities:{loadSession:true}}}));
      } else if (method === 'session/new') {
        // Emit available_commands_update with unset sessionId before session/new replies.
        console.log(JSON.stringify({method:'session/update', params:{update:{sessionUpdate:'available_commands_update', availableCommands:[{name:'goal'}]}}}));
        console.log(JSON.stringify({id, result:{sessionId:'sess-1'}}));
      } else if (method === 'session/prompt') {
        console.log(JSON.stringify({id, error:{code:-32099, message:'quota hit', data:{reason:'STOP_REASON_QUOTA_EXHAUSTED'}}}));
      }
    });
  `;
  writeFileSync(binary, source, { mode: 0o700 });
  const facts = { binary, binaryHash: createHash('sha256').update(source).digest('hex') };
  await acpCheck(facts, cwd, cwd, async (call, _caps, waitUpdate) => {
    const { result } = await call('session/new', { cwd, mcpServers: [] });
    const update = await waitUpdate(result.sessionId, u => u.sessionUpdate === 'available_commands_update', 1000);
    assert.ok(update.availableCommands.some(c => c.name === 'goal'));
    assert.equal(await waitUpdate(result.sessionId, () => true, 20), null);
    await assert.rejects(
      call('session/prompt', { sessionId: result.sessionId, prompt: [] }),
      err => err.code === -32099 && err.data?.reason === 'STOP_REASON_QUOTA_EXHAUSTED',
    );
  });
});

test('installed agy replays imported fixtures, verifies supportsGoal on fresh and cached paths, and rejects a changed cached template',
  { skip: process.env.CODEX_AGY_INTEGRATION !== '1' }, async t => {
    const stateDir = workspace(t);
    const fresh = await verifyInstallation({ stateDir });
    assert.equal(fresh.supportsGoal, true);
    const cached = await verifyInstallation({ stateDir });
    assert.equal(cached.supportsGoal, true);
    appendFileSync(fresh.template, 'changed');
    await assert.rejects(verifyInstallation({ stateDir }), /Invalid Antigravity verification cache/);
  });

test('installed agy runs /goal, disarms GoalState after cancel + failed run_command via clean rebuild, and handles 1-step plain follow-up',
  { skip: process.env.CODEX_AGY_INTEGRATION !== '1', timeout: 120000 }, async t => {
    const stateDir = workspace(t);
    const home = workspace(t);
    const cwd = workspace(t);
    const facts = await verifyInstallation({ stateDir });
    assert.equal(facts.supportsGoal, true);
    // Step 1: Run a /goal that runs a failing shell command, cancel it mid-run, then rebuild cleanly.
    let cancelledId;
    await acpCheck(facts, home, cwd, async call => {
      const { result } = await call('session/new', { cwd, mcpServers: [] });
      cancelledId = result.sessionId;
      const controller = new AbortController();
      let sawTool = false;
      const reply = await call('session/prompt', {
        sessionId: cancelledId,
        prompt: [{ type: 'text', text: '/goal Run the shell command `false` using run_command, then keep checking until a file named never-exists-xyz appears. Do not emit GOAL_COMPLETE.' }],
      }, {
        signal: controller.signal,
        update: update => {
          if ((update.sessionUpdate === 'tool_call_update' || update.sessionUpdate === 'tool_call') &&
              ['failed', 'completed'].includes(update.status) && !sawTool) {
            sawTool = true;
            controller.abort();
          }
        },
      });
      assert.equal(reply.result.stopReason, 'cancelled');
    }, true, undefined, ['--dangerously-skip-permissions']);

    // Step 2: Export cancelled conversation, drop artifacts, rebuild via importConversation (also tests failed run_command checkReplay).
    const exported = await exportConversation(cancelledId, { ...facts, home, stateDir });
    const cleaned = { ...exported, entries: exported.entries.filter(entry => entry.kind !== 'artifact') };
    const rebuilt = await importConversation(cleaned, { ...facts, home, stateDir, cwd });

    // Step 3: Send a plain prompt on the rebuilt conversation — must finish in 1 step with no goal_stop_hook hijacking.
    await acpCheck(facts, home, cwd, async call => {
      await call('session/load', { sessionId: rebuilt.conversationId, cwd, mcpServers: [] });
      let sawOutput = false;
      let postUsage = 0;
      const reply = await call('session/prompt', {
        sessionId: rebuilt.conversationId,
        prompt: [{ type: 'text', text: 'Reply with only the word OK and nothing else.' }],
      }, {
        update: update => {
          if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) sawOutput = true;
          if (update.sessionUpdate === 'usage_update' && sawOutput && update.used > 0) postUsage += 1;
        },
      });
      assert.equal(reply.result.stopReason, 'end_turn');
      assert.equal(postUsage, 1);
    }, true, undefined, ['--dangerously-skip-permissions']);
  });

test('interrupt stops a pending ACP setup request with SIGTERM before SIGKILL', { timeout: 4000 }, async t => {
  const cwd = workspace(t);
  const binary = join(cwd, 'fake-agy');
  const marker = join(cwd, 'signal.txt');
  const source = `#!/usr/bin/env node
    const fs = require('node:fs');
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'SIGTERM'); process.exit(0); });
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method, id} = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({id, result:{protocolVersion:1, agentCapabilities:{loadSession:true, promptCapabilities:{image:true}}}}));
    });
  `;
  writeFileSync(binary, source, { mode: 0o700 });
  const facts = { binary, binaryHash: createHash('sha256').update(source).digest('hex') };
  const controller = new AbortController();
  await assert.rejects(acpCheck(facts, cwd, cwd, call => {
    const setup = call('session/new', {cwd, mcpServers:[]});
    controller.abort(new Error('fixture interrupted'));
    return setup;
  }, false, controller.signal), /fixture interrupted/);
  assert.equal(readFileSync(marker, 'utf8'), 'SIGTERM');
});
