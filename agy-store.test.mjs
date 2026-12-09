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
import { verifyInstallation } from './adapters/agy/guard.mjs';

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

test('Gemini import projects Codex goal objectives and agent messages as user context', () => {
  const goal = { kind: 'goal_objective', content: [{ kind: 'text', text: 'Finish the release.' }, { kind: 'image', url: 'data:image/png;base64,AA==' }] };
  const agentPlain = { kind: 'agent_message', content: [{ kind: 'text', text: 'From /root: ' }, { kind: 'opaque', value: { type: 'encrypted_content', encrypted_content: 'check tests' } }] };
  const agentEncrypted = { kind: 'agent_message', content: [{ kind: 'text', text: 'From /root: ' }, { kind: 'opaque', value: { type: 'encrypted_content', encrypted_content: 'gAAAAABtestciphertext==' } }] };
  const plan = planImport(history([message('assistant', 'Before goal.'), goal, message('assistant', 'After goal.'), agentPlain, agentEncrypted]));
  assert.equal(plan.steps[1].userInput.userResponse, 'Goal objective update:\nFinish the release.');
  assert.deepEqual(plan.steps[1].userInput.media.map(media => media.mimeType), ['image/png']);
  assert.deepEqual(plan.replay.slice(0, 3), [
    { kind: 'assistant', text: 'Before goal.' },
    { kind: 'user', text: 'Goal objective update:\nFinish the release.' },
    { kind: 'assistant', text: 'After goal.' },
  ]);
  assert.equal(plan.steps[3].userInput.userResponse, 'From /root: check tests');
  assert.match(plan.steps[4].userInput.userResponse, /encrypted for OpenAI models/);
});

test('installed agy replays imported fixtures and rejects a changed cached template',
  { skip: process.env.CODEX_AGY_INTEGRATION !== '1' }, async t => {
    const stateDir = workspace(t);
    const facts = await verifyInstallation({ stateDir });
    appendFileSync(facts.template, 'changed');
    await assert.rejects(verifyInstallation({ stateDir }), /Invalid Antigravity verification cache/);
  });

test('interrupt stops a pending ACP setup request', { timeout: 4000 }, async t => {
  const cwd = workspace(t);
  const binary = join(cwd, 'fake-agy');
  const source = `#!/usr/bin/env node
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
});
