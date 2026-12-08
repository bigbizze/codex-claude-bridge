import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpPrompt } from './adapters/agy/prompt.mjs';
import { geminiSkills, mapMentions } from './adapters/agy/skills.mjs';
import { storeInlineImages } from './image-data.mjs';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('Gemini image prompts take the type from the image bytes and refuse bad input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'shot.jpg'), png);
  await writeFile(join(dir, 'notes.png'), 'plain text');
  const [local] = await acpPrompt([{ type: 'localImage', path: 'shot.jpg' }], dir);
  assert.deepEqual(local, { type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  const [inline] = await acpPrompt([{ type: 'image', url: 'data:IMAGE/PNG;base64,' + png.toString('base64') }], dir);
  assert.equal(inline.mimeType, 'image/png');
  for (const [part, error] of [
    [{ type: 'localImage' }, /need a file path/],
    [{ type: 'localImage', path: '' }, /need a file path/],
    [{ type: 'localImage', path: 'notes.png' }, /Not a PNG/],
    [{ type: 'image', url: 'https://example.com/a.png' }, /base64 image data URLs/],
    [{ type: 'image', url: 'data:image/png;base64,iVBO\u2003Rw0KGgo=' }, /base64 image data URLs/],
  ]) await assert.rejects(acpPrompt([part], dir), error);
});

test('inline images are saved once by content and the turn keeps only their path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-images-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = 'data:image/png;base64,' + png.toString('base64');
  const [first, text, second] = storeInlineImages(dir, [{ type: 'image', url }, { type: 'text', text: 'hi' }, { type: 'image', url }]);
  assert.equal(first.type, 'localImage');
  assert.deepEqual(second, first);
  assert.deepEqual(text, { type: 'text', text: 'hi' });
  assert.deepEqual(await acpPrompt([first], dir), [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
});

test('Codex skills reach agy in Gemini format and skip names that agy already has', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skill = (dir, name, scope, extra = {}) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Use $relay and $pr:review:no-file, keep $HOME.\nargument-hint: <pr>\n---\nRun $relay.\n`);
    return { name, scope, enabled: true, path: join(dir, 'SKILL.md'), ...extra };
  };
  const home = join(root, 'home'), cwd = join(root, 'ws');
  mkdirSync(cwd);
  skill(join(home, '.gemini', 'config', 'skills', 'relay'), 'relay', 'user');
  const catalog = [
    skill(join(root, 'codex', 'pr-review'), 'pr:review:no-file', 'user'),
    skill(join(root, 'codex', 'relay'), 'relay', 'user'),
    skill(join(root, 'codex', 'sys'), 'system-skill', 'system'),
    skill(join(root, 'codex', 'plugin'), 'plugin-skill', 'user', { pluginId: 'p' }),
  ];
  const result = geminiSkills(catalog, cwd, { home, stateDir: join(root, 'state') });
  assert.deepEqual([...result.names], [['pr:review:no-file', 'pr-review-no-file'], ['relay', 'relay']]);
  assert.deepEqual(readdirSync(join(result.dir, '.agents', 'skills')), ['pr-review-no-file']);
  assert.equal(readFileSync(join(result.dir, '.agents', 'skills', 'pr-review-no-file', 'SKILL.md'), 'utf8'),
    '---\nname: pr-review-no-file\ndescription: Use /relay and /pr-review-no-file, keep $HOME.\n---\nRun /relay.\n');
  assert.equal(mapMentions('try $pr:review:no-file: now', result.names), 'try /pr-review-no-file: now');
  const item = skill => ({ type: 'skill', name: skill.name, path: skill.path });
  assert.deepEqual(await acpPrompt([{ type: 'text', text: 'go' }, item(catalog[0]), item(catalog[2])], cwd, result.names),
    [{ type: 'text', text: 'go' }, { type: 'text', text: '/pr-review-no-file' }]);
  await assert.rejects(acpPrompt([item(catalog[3])], cwd, result.names), /cannot use this Codex skill: plugin-skill/);
  // A prefix of a mentioned name is still added, and an escaped $ stays.
  const names = new Map([['pr:review', 'pr-review'], ['pr:review:no-file', 'pr-review-no-file']]);
  assert.deepEqual(await acpPrompt([{ type: 'text', text: 'use $pr:review:no-file, not \\$pr:review' }, { type: 'skill', name: 'pr:review' }], cwd, names),
    [{ type: 'text', text: 'use /pr-review-no-file, not \\$pr:review' }, { type: 'text', text: '/pr-review' }]);
  // A broken link and a script in a skill folder: the turn continues and the script stays executable.
  writeFileSync(join(root, 'codex', 'pr-review', 'run.sh'), 'echo');
  chmodSync(join(root, 'codex', 'pr-review', 'run.sh'), 0o755);
  symlinkSync(join(root, 'missing'), join(root, 'codex', 'pr-review', 'broken'));
  const copied = geminiSkills(catalog, cwd, { home, stateDir: join(root, 'state') });
  assert.notEqual(copied.dir, result.dir);
  assert.deepEqual(readdirSync(join(copied.dir, '.agents', 'skills', 'pr-review-no-file')).sort(), ['SKILL.md', 'run.sh']);
  assert.ok(statSync(join(copied.dir, '.agents', 'skills', 'pr-review-no-file', 'run.sh')).mode & 0o100);
  // A link to a sibling folder and a link cycle: both folders are copied once each and the cycle is left out.
  mkdirSync(join(root, 'codex', 'pr-review', 'shared'));
  writeFileSync(join(root, 'codex', 'pr-review', 'shared', 'lib.sh'), 'echo');
  symlinkSync('shared', join(root, 'codex', 'pr-review', 'alias'));
  symlinkSync('..', join(root, 'codex', 'pr-review', 'shared', 'up'));
  symlinkSync('../..', join(root, 'codex', 'pr-review', 'outside'));
  // A workspace skill linked outside the workspace is ignored by agy, so the Codex skill is still copied.
  mkdirSync(join(cwd, '.agents', 'skills'), { recursive: true });
  symlinkSync(join(root, 'codex', 'pr-review'), join(cwd, '.agents', 'skills', 'linked'));
  const linked = geminiSkills(catalog, cwd, { home, stateDir: join(root, 'state') });
  const skillDir = join(linked.dir, '.agents', 'skills', 'pr-review-no-file');
  assert.deepEqual(readdirSync(skillDir).sort(), ['SKILL.md', 'alias', 'run.sh', 'shared']);
  assert.deepEqual(readdirSync(join(skillDir, 'shared')), ['lib.sh']);
  assert.equal(linked.names.get('pr:review:no-file'), 'pr-review-no-file');
  // A path that starts with a skill name is not a mention, and a mention after the skill item is not repeated.
  assert.deepEqual(await acpPrompt([{ type: 'text', text: 'read /relay/config.json' }, { type: 'skill', name: 'relay' }], cwd, linked.names),
    [{ type: 'text', text: 'read /relay/config.json' }, { type: 'text', text: '/relay' }]);
  assert.deepEqual(await acpPrompt([{ type: 'skill', name: 'relay' }, { type: 'text', text: 'run $relay' }], cwd, linked.names),
    [{ type: 'text', text: 'run /relay' }]);
});
