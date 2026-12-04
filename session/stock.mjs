import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function stockCodex() {
  const configured = process.env.CODEX_BRIDGE_STOCK_CODEX;
  if (configured && !isAbsolute(configured)) throw new Error('CODEX_BRIDGE_STOCK_CODEX must be an absolute path');
  const self = realpathSync(fileURLToPath(new URL('../bin/codex.mjs', import.meta.url)));
  const candidates = configured ? [configured] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'codex'));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      const path = realpathSync(candidate);
      if (path !== self && statSync(path).isFile()) return path;
    } catch {}
  }
  throw new Error('Cannot find the stock Codex executable. Set CODEX_BRIDGE_STOCK_CODEX to its absolute path.');
}
