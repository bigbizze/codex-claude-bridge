import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installedBinary, verifyInstallation } from './guard.mjs';
import { acpCheck } from './acp-check.mjs';

import { sortCatalog } from '../../proxy/model-catalog.mjs';

const order = ['low', 'medium', 'high', 'xhigh'];
export function modelFamilies(models) {
  const families = new Map();
  for (const { modelId, name } of models) {
    const match = /^(gemini-\d+(?:\.\d+)?-[a-z0-9-]+)-(low|medium|high|xhigh)$/.exec(modelId);
    if (!match) continue;
    const [, family, effort] = match;
    if (!families.has(family)) families.set(family, { model: 'gemini/' + family, displayName: name.replace(/\s*\([^()]*\)$/, ''), ids: {} });
    families.get(family).ids[effort] = modelId;
  }
  return [...families.values()];
}
export function selectModel(families, model, requested) {
  const family = families.find(entry => entry.model === model);
  if (!family) throw new Error('Gemini model is unavailable: ' + model);
  const allowed = order.filter(effort => family.ids[effort]);
  const index = requested === 'max' ? order.length - 1 : order.indexOf(requested ?? 'low');
  const effort = allowed.findLast(value => order.indexOf(value) <= index) ?? allowed[0];
  return { model, effort, acpModel: family.ids[effort] };
}
export function withGeminiModels(catalog, families, images) {
  const base = catalog.models.find(entry => entry.slug.startsWith('anthropic/'));
  const entries = families.map(({ model, ids }) => {
    const efforts = order.filter(value => ids[value]);
    return { ...base, slug: model, display_name: model, description: 'Runs in Antigravity CLI',
      visibility: 'list', input_modalities: images ? ['text', 'image'] : ['text'], default_reasoning_level: efforts[0],
      supported_reasoning_levels: efforts.map(effort => ({ effort, description: effort })) };
  });
  return sortCatalog([...catalog.models, ...entries]);
}
// A replaced or updated agy changes its resolved path, inode, size or times.
function executableStamp() {
  const binary = installedBinary('agy');
  const { ino, size, mtimeMs, ctimeMs } = statSync(binary);
  return JSON.stringify([binary, ino, size, mtimeMs, ctimeMs]);
}
export async function discoverGemini() {
  const stamp = executableStamp();
  const facts = await verifyInstallation();
  const home = mkdtempSync(join(tmpdir(), 'bridge-agy-models-'));
  try {
    return await acpCheck(facts, home, home, async (call, capabilities) => {
      const { result } = await call('session/new', { cwd: home, mcpServers: [] });
      // List image input only when this agy accepts image prompts.
      return { stamp, facts, images: Boolean(capabilities.promptCapabilities?.image), families: modelFamilies(result.models.availableModels) };
    }, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
export function needsGeminiRefresh(backend, { stamp = executableStamp } = {}) {
  if (backend?.refreshing) return true;
  if (!backend?.stamp) return false;
  try { return stamp() !== backend.stamp; } catch { return true; }
}
function saveModels(cacheFile, { families, images }) {
  const pending = cacheFile + '.' + process.pid + '.tmp';
  try {
    writeFileSync(pending, JSON.stringify({ families, images }), { mode: 0o600 });
    renameSync(pending, cacheFile);
  } catch (error) {
    rmSync(pending, { force: true });
    console.error('Cannot save the Gemini models: ' + error.message);
  }
}
function savedModels(cacheFile) {
  try {
    const { families, images } = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!families.every(({ model, ids }) => model.startsWith('gemini/') && order.some(effort => typeof ids[effort] === 'string'))) {
      throw new Error('Invalid model list');
    }
    return { families, images: images === true };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Cannot read the saved Gemini models: ' + error.message);
    return { families: [] };
  }
}
// The service can start at boot, before the login keyring that holds the agy sign-in is unlocked.
// Codex reads its model catalog only once, so list the last known models. The first turn verifies agy again.
export async function startGemini(cacheFile, { discover = discoverGemini, stamp = executableStamp } = {}) {
  try {
    const found = await discover();
    if (!found.families.length) throw new Error('Antigravity returned no Gemini models');
    saveModels(cacheFile, found);
    return { ...found, cacheFile };
  } catch (error) {
    console.error('Gemini unavailable at startup: ' + error.message);
    try { stamp(); } catch { return { families: [] }; }
    return { ...savedModels(cacheFile), stamp: 'unverified', cacheFile };
  }
}
// Verify an updated agy before a new turn uses it. Concurrent callers share one discovery.
export async function refreshGemini(backend, { discover = discoverGemini, stamp = executableStamp } = {}) {
  if (backend?.refreshing) return backend.refreshing;
  if (!backend?.stamp || stamp() === backend.stamp) return;
  backend.refreshing = discover()
    .then(found => {
      // Keep the old stamp so the next turn tries again.
      if (!found.families.length) throw new Error('Antigravity returned no Gemini models');
      Object.assign(backend, found);
      if (backend.cacheFile) saveModels(backend.cacheFile, found);
    })
    .finally(() => { delete backend.refreshing; });
  return backend.refreshing;
}
// A model can be missing because agy could not sign in at startup. Check agy again before refusing it.
export async function findModel(backend, model, effort) {
  if (!backend.families.some(entry => entry.model === model) && needsGeminiRefresh(backend)) await refreshGemini(backend);
  return selectModel(backend.families, model, effort);
}
