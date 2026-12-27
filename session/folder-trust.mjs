import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// Codex applies the decision for a repository to its linked worktrees. A .git file can name any repository,
// so accept it only when that repository also lists this worktree.
function worktreeRepository(root) {
  const target = /^gitdir:\s*(.+?)\s*$/.exec(readFileSync(join(root, '.git'), 'utf8'))?.[1];
  if (!target) return;
  const gitDir = realpathSync(resolve(root, target));
  if (basename(dirname(gitDir)) !== 'worktrees') return;
  const common = dirname(dirname(gitDir));
  const checkout = resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim());
  const linked = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
  if (basename(checkout) !== '.git' || realpathSync(dirname(checkout)) !== root || realpathSync(linked) !== common) return;
  return basename(common) === '.git' ? dirname(common) : undefined;
}

function repositoryRoot(folder) {
  for (let current = folder; ; current = dirname(current)) {
    const git = statSync(join(current, '.git'), { throwIfNoEntry: false });
    if (git && !git.isDirectory()) return worktreeRepository(current);
    if (git && existsSync(join(current, '.git', 'HEAD'))) return current;
    if (dirname(current) === current) return;
  }
}

// Codex trusts a folder without asking when a full-access thread starts there and no decision is saved.
// A remote TUI asks only when it has -C, so the launcher must know whether the decision exists.
export function hasTrustDecision(projects, cwd) {
  const decided = path => typeof projects?.[path]?.trust_level === 'string';
  try {
    const folder = realpathSync(cwd);
    return decided(folder) || decided(repositoryRoot(folder));
  } catch { return false; }
}
