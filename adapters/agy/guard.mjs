import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { metadataSchema, stepSchema, verifyDescriptors } from './descriptors.mjs';
import { databasePath, readRows, snapshot, writeConversation } from './store.mjs';
import { acpCheck } from './acp-check.mjs';
import { planImport } from './import.mjs';
import { fromAgyRows } from './export.mjs';
import { create, toBinary } from '@bufbuild/protobuf';
import fields from './fields.json' with { type: 'json' };
import schema from './schema.json' with { type: 'json' };

const hash = data => createHash('sha256').update(data).digest('hex');
const importerVersion = 1;

export function installedBinary(command) {
  for (const candidate of command.includes('/') ? [command] : process.env.PATH.split(delimiter).map(dir => join(dir, command))) {
    try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch {}
  }
  throw new Error('Antigravity executable unavailable: ' + command);
}

function installation(options) {
  const binary = installedBinary(options.binary ?? 'agy');
  const bytes = readFileSync(binary);
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
  const binaryHash = hash(bytes);
  const adapterHash = ['descriptors', 'store', 'import', 'export', 'guard', 'acp-check', '../../image-data', '../../agent-message'].map(name =>
    hash(readFileSync(new URL('./' + name + '.mjs', import.meta.url))));
  const key = hash(JSON.stringify([binaryHash, schema, fields, importerVersion, adapterHash]));
  const root = options.stateDir ?? join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'codex-claude-bridge', 'agy-verified');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const cache = join(root, key);
  const template = join(cache, 'template.db');
  let supportsGoal;
  if (existsSync(cache)) {
    const verdict = JSON.parse(readFileSync(join(cache, 'verified.json'), 'utf8'));
    if (verdict.key !== key || verdict.version !== version || verdict.templateHash !== hash(readFileSync(template)) ||
        typeof verdict.supportsGoal !== 'boolean') {
      throw new Error('Invalid Antigravity verification cache: ' + cache);
    }
    supportsGoal = verdict.supportsGoal;
  } else verifyDescriptors(bytes);
  return { binary, binaryHash, version, key, cache, template, root, supportsGoal };
}

export function replayEvents(updates) {
  const events = [];
  for (const update of updates) {
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
      case 'agent_message_chunk':
        if (update.content?.type !== 'text') throw new Error('Unexpected non-text Antigravity replay');
        events.push({ kind: update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant', text: update.content.text });
        break;
      case 'tool_call':
        events.push({ kind: 'tool', id: update.toolCallId, name: update.name, args: update.rawInput, status: update.status,
          ...(update.rawOutput !== undefined && { text: update.rawOutput }) });
        break;
      case 'config_option_update': case 'available_commands_update': case 'session_info_update': case 'usage_update': break;
      default: throw new Error('Unexpected Antigravity replay event: ' + update.sessionUpdate);
    }
  }
  return events;
}

async function checkReplay(facts, home, cwd, id, plan, isolated, signal) {
  const rows = readRows(databasePath(home, id), id);
  if (rows.length !== plan.steps.length || rows.some((row, index) => {
    const step = plan.steps[index];
    const encoded = create(stepSchema, step);
    const metadataMatches = encoded.metadata ? row.metadata && Buffer.from(row.metadata).equals(toBinary(metadataSchema, encoded.metadata)) : row.metadata === null;
    return row.step_type !== step.type || row.status !== step.status || !metadataMatches ||
      !Buffer.from(row.step_payload).equals(toBinary(stepSchema, encoded));
  })) throw new Error('Antigravity stored steps differ from the import');
  const expected = plan.replay;
  await acpCheck(facts, home, cwd, async call => {
    const { updates } = await call('session/load', { sessionId: id, cwd, mcpServers: [] });
    const replay = replayEvents(updates);
    const mismatch = expected.findIndex((event, index) => {
      const actual = replay[index];
      if (event.kind !== 'tool' || !actual || !Object.hasOwn(event, 'text')) return !isDeepStrictEqual(event, actual);
      // ACP renders tool results for the UI. The stored payload above carries
      // the complete result even for tool kinds without an ACP output renderer.
      const { text, ...header } = event;
      if (!Object.hasOwn(actual, 'text')) return !isDeepStrictEqual(header, actual);
      if (event.name === 'run_command' && typeof actual.text === 'object') {
        return !isDeepStrictEqual({ ...header, text: { output: text } }, actual);
      }
      return !isDeepStrictEqual(event, actual);
    });
    if (mismatch >= 0 || replay.length !== expected.length) {
      throw new Error(`Antigravity replay differs at event ${mismatch < 0 ? expected.length : mismatch} (${replay.length}/${expected.length} events)`);
    }
  }, isolated, signal);
}

const message = (role, text) => ({ kind: 'message', role, content: [{ kind: 'text', text }] });
// A 1x1 PNG.
const image = { kind: 'image', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' };
function fixtures() {
  const user = message('user', 'Read the fixture.');
  const withImage = { ...user, content: [...user.content, image] };
  const imageOnly = { kind: 'message', role: 'user', content: [image] };
  const goal = { kind: 'goal_objective', content: [{ kind: 'text', text: 'Complete the fixture goal.' }] };
  const call = { kind: 'tool_call', callId: 'bridge-fixture', name: 'read_file', arguments: { encoding: 'json', value: '{"Path":"fixture.txt"}' } };
  const result = { kind: 'tool_result', callId: call.callId, content: [{ kind: 'text', text: 'fixture result' }] };
  const failedRun = [
    { ...call, name: 'run_command', callId: 'check-run-fail', arguments: { encoding: 'json', value: '{"CommandLine":"false"}' } },
    { ...result, callId: 'check-run-fail', isError: true, content: [{ kind: 'text', text: 'Command exited with code 1.' }] },
  ];
  const tools = ['exec_command', 'apply_patch', 'run_command', 'read_file'].flatMap((name, index) => {
    const callId = 'check-' + index;
    return [{ ...call, name, callId }, { ...result, callId, content: [{ kind: 'text', text: name === 'read_file' ? '' : 'ok' }] }];
  });
  return [[user, message('assistant', 'Calling tool.'), ...tools, ...failedRun, message('assistant', 'Finished.'), user, message('assistant', 'Next turn.')], [user, goal, message('assistant', 'Fixture answer.')],
    [withImage, message('assistant', 'Image answer.'), message('assistant', 'Calling tool.'), imageOnly, message('assistant', 'Second image answer.')],
    [user, call, result], [user, call],
    Array.from({ length: 128 }, (_, index) => message(index % 2 ? 'assistant' : 'user', 'Replay fixture ' + index))];
}

export async function verifyInstallation(options = {}) {
  options.signal?.throwIfAborted();
  const facts = installation(options);
  if (existsSync(facts.cache)) return facts;
  const home = mkdtempSync(join(tmpdir(), 'agy-guard-'));
  const pending = mkdtempSync(join(facts.root, '.verify-'));
  try {
    const template = join(pending, 'template.db');
    let supportsGoal = false;
    await acpCheck(facts, home, home, async (call, _caps, waitUpdate) => {
      const { result } = await call('session/new', { cwd: home, mcpServers: [] });
      const commands = await waitUpdate(result.sessionId, update => update.sessionUpdate === 'available_commands_update', 2000);
      supportsGoal = Boolean(commands?.availableCommands?.some(cmd => cmd.name === 'goal'));
      const file = databasePath(home, result.sessionId);
      const deadline = Date.now() + 5000;
      while (!existsSync(file) && Date.now() < deadline) await delay(50, undefined, { signal: options.signal });
      await snapshot(file, template);
      if (readRows(template, result.sessionId).length) throw new Error('Expected an empty Antigravity template');
    }, true, options.signal);
    for (const entries of fixtures()) {
      const plan = planImport({ version: 1, scope: 'request', entries });
      const { conversationId } = writeConversation(home, template, plan.steps);
      await checkReplay(facts, home, home, conversationId, plan, true, options.signal);
    }
    writeFileSync(join(pending, 'verified.json'), JSON.stringify({ key: facts.key, version: facts.version,
      templateHash: hash(readFileSync(template)), supportsGoal }), { mode: 0o600 });
    try { renameSync(pending, facts.cache); }
    catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; return installation(options); }
    return { ...facts, supportsGoal };
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(pending, { recursive: true, force: true });
  }
}

export async function importConversation(history, options = {}) {
  if (process.env.CODEX_BRIDGE_AGY_IMPORT === '0') throw new Error('Antigravity import is off (CODEX_BRIDGE_AGY_IMPORT=0)');
  const plan = planImport(history);
  const facts = await verifyInstallation(options);
  const home = options.home ?? homedir();
  const imported = writeConversation(home, facts.template, plan.steps);
  try {
    await checkReplay(facts, home, resolve(options.cwd ?? process.cwd()), imported.conversationId, plan, Boolean(options.home && options.home !== homedir()), options.signal);
    return imported;
  } catch (error) {
    const path = databasePath(home, imported.conversationId);
    const quarantine = mkdtempSync(join(dirname(path), '.bridge-rejected-'));
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(path + suffix)) renameSync(path + suffix, join(quarantine, imported.conversationId + '.db' + suffix));
    throw new Error(error.message + '. Rejected import saved in ' + quarantine, { cause: error });
  }
}

export async function exportConversation(id, options = {}) {
  const facts = installation(options);
  return readConversation(facts, id, options);
}

export async function assertResumable(id, options = {}) {
  const facts = await verifyInstallation(options);
  if (options.binaryHash && options.binaryHash !== facts.binaryHash) throw new Error('Antigravity changed since the ACP process started');
  await readConversation(facts, id, options);
  return facts.binary;
}

async function readConversation(facts, id, options) {
  const privateDir = mkdtempSync(join(facts.root, '.snapshot-'));
  try {
    const copy = join(privateDir, randomUUID());
    await snapshot(databasePath(options.home ?? homedir(), id), copy);
    return fromAgyRows(readRows(copy, id, options.fromStep ?? 0));
  } finally { rmSync(privateDir, { recursive: true, force: true }); }
}
