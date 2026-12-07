import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';

// agy loads skills in the same SKILL.md format as Codex. These are the parts that are only Codex format.
export const agyName = name => name.replaceAll(':', '-');
const pruneAge = 7 * 24 * 60 * 60 * 1000;

function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  return match ? { block: match[1], body: text.slice(match[0].length) } : { block: '', body: text };
}

function skillName(file, folder) {
  const line = /^name:\s*(.*?)\s*$/m.exec(frontMatter(readFileSync(file, 'utf8')).block);
  return line?.[1].replace(/^(["'])(.*)\1$/, '$2') || folder;
}

function skillNames(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(folder => existsSync(join(root, folder, 'SKILL.md')))
    .map(folder => skillName(join(root, folder, 'SKILL.md'), folder));
}

// The skills that agy loads by itself: workspace folders from cwd up to the repository root, the user's
// ~/.gemini/config/skills and agy's built-in skills.
export function existingGeminiSkills(cwd, home = homedir()) {
  const folders = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    folders.push(dir);
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) break;
  }
  if (!existsSync(join(folders.at(-1), '.git'))) folders.splice(1);
  const roots = folders.flatMap(dir => ['.agents', '.agent', '_agents', '_agent'].map(dot => join(dir, dot, 'skills')));
  roots.push(join(home, '.gemini', 'config', 'skills'), join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'));
  return roots.flatMap(skillNames);
}

// Codex refers to a skill as $name. agy uses /name. Only names in the map change, so text such as $HOME stays.
export function mapMentions(text, names) {
  return text.replace(/\$([A-Za-z0-9_:-]+)/g, (match, name) => {
    const trimmed = name.replace(/[:-]+$/, '');
    return names.has(trimmed) ? '/' + names.get(trimmed) + name.slice(trimmed.length) : match;
  });
}

// agy reads only name and description. Codex keys such as argument-hint are removed.
export function geminiSkillFile(text, name, names) {
  const { block, body } = frontMatter(text);
  const description = /^description:.*(?:\r?\n[ \t]+.*)*/m.exec(block)?.[0];
  return mapMentions('---\nname: ' + name + '\n' + (description ? description + '\n' : '') + '---\n' + body, names);
}

function files(dir) {
  return readdirSync(dir).sort().flatMap(entry => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

// Copy the user's and the repository's Codex skills into a folder that agy loads with --add-dir. agy does not
// follow symbolic links there, so the folder holds real copies. A skill whose agy name agy already has is skipped,
// and a mention of it goes to that skill.
export function geminiSkills(catalog, cwd, { home = homedir(), stateDir }) {
  const existing = new Map(existingGeminiSkills(cwd, home).map(name => [agyName(name), name]));
  const names = new Map(), copies = [], warnings = [];
  for (const skill of catalog) {
    if (!skill.enabled || skill.pluginId || !['user', 'repo'].includes(skill.scope)) continue;
    const name = agyName(skill.name);
    if (existing.has(name)) { names.set(skill.name, existing.get(name)); continue; }
    if (copies.some(copy => copy.name === name)) {
      warnings.push(`Codex skill ${skill.name} is not available to Gemini. Another skill has the Gemini name ${name}.`);
      continue;
    }
    names.set(skill.name, name);
    copies.push({ name, dir: realpathSync(dirname(skill.path)) });
  }
  const contents = copies.flatMap(({ name, dir }) => files(dir).map(file => {
    const bytes = readFileSync(file);
    const skillFile = relative(dir, file) === 'SKILL.md';
    return { path: join(name, relative(dir, file)), bytes: skillFile ? Buffer.from(geminiSkillFile(bytes.toString('utf8'), name, names)) : bytes };
  }));
  const hash = createHash('sha256');
  for (const { path, bytes } of contents) hash.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  const root = join(stateDir, 'agy-skills');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, hash.digest('hex').slice(0, 32));
  if (!existsSync(dir)) {
    const pending = mkdtempSync(join(root, '.pending-'));
    try {
      mkdirSync(join(pending, '.agents', 'skills'), { recursive: true });
      for (const { path, bytes } of contents) {
        const file = join(pending, '.agents', 'skills', path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, bytes);
      }
      try { renameSync(pending, dir); }
      catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    } finally { rmSync(pending, { recursive: true, force: true }); }
  }
  // Each use marks the folder as recent. A folder that no turn used for a week is removed.
  const now = new Date();
  utimesSync(dir, now, now);
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (path !== dir && now - statSync(path).mtimeMs > pruneAge) rmSync(path, { recursive: true, force: true });
  }
  return { dir, names, warnings };
}
