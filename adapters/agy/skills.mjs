import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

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

const inside = (path, folder) => path === folder || path.startsWith(folder === sep ? sep : folder + sep);

function realFile(path) {
  try { return statSync(path).isFile() ? realpathSync(path) : undefined; }
  catch (error) { if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) return undefined; throw error; }
}

// agy follows symbolic links in the user folders. In a workspace it loads a linked skill only when the link target
// stays inside the repository, or inside cwd when there is no repository, so boundary is that folder.
function skillNames(root, boundary) {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(root).flatMap(folder => {
    const file = join(root, folder, 'SKILL.md');
    const real = realFile(file);
    if (!real || (boundary && !inside(real, realpathSync(boundary)))) return [];
    return [skillName(file, folder)];
  });
}

// The skills that agy discovers by itself (checked with agy 1.5.25): workspace folders from cwd up to the repository
// root, and the user folders ~/.agents/skills, ~/.gemini/skills, ~/.gemini/config/skills and
// ~/.gemini/antigravity-cli/skills. agy mounts only some of its built-in skills, by name, and a copied skill has a higher
// priority than a built-in one, so built-in names are not checked.
export function existingGeminiSkills(cwd, home = homedir()) {
  // agy resolves a linked cwd before it looks for the repository.
  const folders = [];
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    folders.push(dir);
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) break;
  }
  if (!existsSync(join(folders.at(-1), '.git'))) folders.splice(1);
  const boundary = folders.at(-1);
  const workspace = folders.flatMap(dir => ['.agents', '.agent', '_agents', '_agent'].flatMap(dot => skillNames(join(dir, dot, 'skills'), boundary)));
  const user = [['.agents', 'skills'], ['.gemini', 'skills'], ['.gemini', 'config', 'skills'], ['.gemini', 'antigravity-cli', 'skills']]
    .flatMap(parts => skillNames(join(home, ...parts)));
  return [...workspace, ...user];
}

// Codex refers to a skill as $name. agy uses /name. Only names in the map change, so text such as $HOME stays.
export function mapMentions(text, names) {
  return text.replace(/(?<![A-Za-z0-9_\\$])\$([A-Za-z0-9_.:-]+)/g, (match, name) => {
    const trimmed = name.replace(/[.:-]+$/, '');
    return names.has(trimmed) ? '/' + names.get(trimmed) + name.slice(trimmed.length) : match;
  });
}

// agy reads only name and description. Codex keys such as argument-hint are removed.
export function geminiSkillFile(text, name, names) {
  const { block, body } = frontMatter(text);
  const description = /^description:[^\r\n]*(?:(?:\r?\n[ \t]*)*\r?\n[ \t]+[^\r\n]*)*/m.exec(block)?.[0];
  return mapMentions('---\nname: ' + name + '\n' + (description ? description + '\n' : '') + '---\n' + body, names);
}

// A broken link, a link cycle or a special file in one skill must not stop every Gemini turn, so they are left out.
// Only files inside the skill folder are copied. A link that leaves it, for example to ~/.codex, is left out.
// ancestors holds the real paths of the folders above, so a link back up is a cycle.
function files(dir, ancestors = [realpathSync(dir)]) {
  return readdirSync(dir).sort().flatMap(entry => {
    const path = join(dir, entry);
    let stat, real;
    try {
      stat = statSync(path);
      real = realpathSync(path);
    } catch (error) {
      if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) return [];
      throw error;
    }
    if (!inside(real, ancestors[0])) return [];
    if (stat.isFile()) return [{ path, mode: stat.mode & 0o111 ? 0o700 : 0o600 }];
    if (!stat.isDirectory() || ancestors.includes(real)) return [];
    return files(path, [...ancestors, real]);
  });
}

// Copy the user's and the repository's Codex skills into a folder that agy loads with --add-dir. agy does not
// follow symbolic links there, so the folder holds real copies. A skill whose agy name agy already has is skipped,
// and a mention of it goes to that skill.
export function geminiSkills(catalog, cwd, { home = homedir(), stateDir }) {
  // agy keeps colons, so an exact name wins. Otherwise the first skill with the same agy name wins, which keeps
  // workspace skills ahead of user skills.
  const found = existingGeminiSkills(cwd, home);
  const existing = new Map();
  for (const name of found.toReversed()) existing.set(agyName(name), name);
  for (const name of found) existing.set(name, name);
  const names = new Map(), copies = [], warnings = [];
  for (const skill of catalog) {
    if (!skill.enabled || skill.pluginId || !['user', 'repo'].includes(skill.scope)) continue;
    const name = agyName(skill.name);
    const match = existing.get(skill.name) ?? existing.get(name);
    if (match) { names.set(skill.name, match); continue; }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      warnings.push(`Codex skill ${skill.name} is not available to Gemini. Its name is not a valid folder name.`);
      continue;
    }
    // macOS file systems usually ignore case, so names that differ only in case would share a folder.
    if (copies.some(copy => copy.name.toLowerCase() === name.toLowerCase())) {
      warnings.push(`Codex skill ${skill.name} is not available to Gemini. Another skill has the Gemini name ${name}.`);
      continue;
    }
    // Codex can list a skill whose folder was removed since it last read the skills.
    const file = realFile(skill.path);
    if (!file) {
      warnings.push(`Codex skill ${skill.name} is not available to Gemini. Its SKILL.md cannot be read.`);
      continue;
    }
    names.set(skill.name, name);
    copies.push({ name, dir: dirname(file) });
  }
  copies.sort((a, b) => a.name < b.name ? -1 : 1);
  const contents = copies.flatMap(({ name, dir }) => files(dir).map(({ path: file, mode }) => {
    const bytes = readFileSync(file);
    const skillFile = relative(dir, file) === 'SKILL.md';
    return { path: join(name, relative(dir, file)), mode, bytes: skillFile ? Buffer.from(geminiSkillFile(bytes.toString('utf8'), name, names)) : bytes };
  }));
  const hash = createHash('sha256');
  for (const { path, mode, bytes } of contents) {
    hash.update(path).update('\0').update(String(mode)).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  }
  const root = join(stateDir, 'agy-skills');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, hash.digest('hex').slice(0, 32));
  // Another turn can remove an old folder at any time, so a failed mark means the folder must be written again.
  const now = new Date();
  try { utimesSync(dir, now, now); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const pending = mkdtempSync(join(root, '.pending-'));
    try {
      mkdirSync(join(pending, '.agents', 'skills'), { recursive: true });
      for (const { path, mode, bytes } of contents) {
        const file = join(pending, '.agents', 'skills', path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, bytes, { mode });
      }
      try { renameSync(pending, dir); }
      catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    } finally { rmSync(pending, { recursive: true, force: true }); }
    utimesSync(dir, now, now);
  }
  // Each use marks the folder as recent. A folder that no turn used for a week is removed.
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const modified = path === dir ? undefined : statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (!(now - modified > pruneAge)) continue;
    // Rename first, so a turn that marks this folder at the same time gets ENOENT and writes it again.
    const trash = join(root, '.removed-' + randomUUID());
    try { renameSync(path, trash); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    rmSync(trash, { recursive: true, force: true });
  }
  return { dir, names, warnings };
}
