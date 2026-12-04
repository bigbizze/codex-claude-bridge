import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fromBinary } from '@bufbuild/protobuf';
import { acpCheck } from './acp-check.mjs';
import { generationSchema } from './descriptors.mjs';
import { importConversation, verifyInstallation } from './guard.mjs';
import { databasePath, readRows, snapshot } from './store.mjs';

async function liveCheck(facts) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-recall-'));
  const home = homedir();
  const user = 'Remember user marker ' + randomUUID();
  const assistant = 'Assistant marker ' + randomUUID();
  const text = value => [{ kind: 'text', text: value }];
  const tools = [
    { name: 'read_file', args: { Path: 'fixture.txt' } },
    { name: 'exec_command', args: { cmd: 'echo fixture' } },
    { name: 'apply_patch', args: { input: 'fixture patch' } },
    { name: 'run_command', args: { CommandLine: 'echo fixture' } },
    { name: 'read_file', args: { Path: 'empty.txt' }, result: '' },
  ].map(tool => ({ id: randomUUID(), result: 'Tool result marker ' + randomUUID(), ...tool }));
  let conversationId;
  try {
    ({ conversationId } = await importConversation({ version: 1, scope: 'request', entries: [
      { kind: 'message', role: 'user', content: text(user) },
      ...tools.flatMap(tool => [
        { kind: 'tool_call', callId: tool.id, name: tool.name, arguments: { encoding: 'json', value: JSON.stringify(tool.args) } },
        { kind: 'tool_result', callId: tool.id, content: text(tool.result) },
      ]),
      { kind: 'message', role: 'assistant', content: text(assistant) },
    ] }, { cwd }));
    const params = { sessionId: conversationId };
    await acpCheck(facts, home, cwd, async call => {
      readRows(databasePath(home, conversationId), conversationId);
      await call('session/load', { ...params, cwd, mcpServers: [] });
      await call('session/set_model', { ...params, modelId: 'gemini-4-neon-low' });
      const reply = await call('session/prompt', { ...params, prompt: [{ type: 'text', text: 'Reply OK only. Do not use tools.' }] });
      if (reply.result.stopReason !== 'end_turn' || reply.updates.some(update => update.sessionUpdate.startsWith('tool_call'))) {
        throw new Error('Unexpected Antigravity live turn');
      }
    }, false);
    const copy = join(cwd, 'checked.db');
    await snapshot(databasePath(home, conversationId), copy);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
      const prompts = row && fromBinary(generationSchema, row.data).chatModel?.messagePrompts;
      if (!prompts?.some(message => message.prompt.includes(user)) || !prompts.some(message => message.prompt.includes(assistant)) ||
        !tools.every(tool => prompts.some(message => message.toolCalls.some(call => call.id === tool.id && call.name === tool.name &&
          call.argumentsJson === JSON.stringify(tool.args))) &&
          prompts.some(message => message.toolCallId === tool.id && message.prompt.includes(tool.result)))) {
        throw new Error('Antigravity generation metadata did not contain the complete linked fixture');
      }
    } finally { db.close(); }
  } finally {
    if (conversationId) for (const suffix of ['', '-wal', '-shm']) rmSync(databasePath(home, conversationId) + suffix, { force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === '--live')) throw new Error('Usage: node adapters/agy/check.mjs [--live]');
  if (args.length && process.env.CODEX_BRIDGE_AGY_IMPORT === '0') throw new Error('--live needs import on; unset CODEX_BRIDGE_AGY_IMPORT=0');
  const facts = await verifyInstallation();
  if (args.length) await liveCheck(facts);
  console.log(`Verified agy ${facts.version}: schema, protobuf fields and replay fixtures${args.length ? ', including live model input' : ''}.`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
