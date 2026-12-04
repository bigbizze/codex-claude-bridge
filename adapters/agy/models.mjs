import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyInstallation } from './guard.mjs';
import { acpCheck } from './acp-check.mjs';

const order = ['low', 'medium', 'high', 'xhigh'];
export function modelFamilies(models) {
  const families = new Map();
  for (const { modelId, name } of models) {
    const match = /^(gemini-4-[a-z0-9-]+)-(low|medium|high|xhigh)$/.exec(modelId);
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
  const index = order.indexOf(requested ?? 'low');
  const effort = allowed.findLast(value => order.indexOf(value) <= index) ?? allowed[0];
  return { model, effort, acpModel: family.ids[effort] };
}
export function pickerModels(families, base) {
  return families.map(({ model, displayName, ids }) => ({ ...base, id: model, model, displayName,
    description: 'Runs in Antigravity CLI', hidden: false, isDefault: false, upgrade: null, upgradeInfo: null,
    availabilityNux: null, inputModalities: ['text'], supportsPersonality: false, serviceTiers: [], additionalSpeedTiers: [],
    defaultServiceTier: null, defaultReasoningEffort: order.find(value => ids[value]),
    supportedReasoningEfforts: order.filter(value => ids[value]).map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })) }));
}
export async function discoverGemini() {
  const facts = await verifyInstallation();
  const home = mkdtempSync(join(tmpdir(), 'bridge-agy-models-'));
  try {
    return await acpCheck(facts, home, home, async call => {
      const { result } = await call('session/new', { cwd: home, mcpServers: [] });
      return { facts, families: modelFamilies(result.models.availableModels) };
    }, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
