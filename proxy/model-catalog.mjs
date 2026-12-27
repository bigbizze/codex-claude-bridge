const tiers = { anthropic: ['fable', 'opus', 'sonnet', 'haiku'], openai: ['astra', 'sol', 'terra', 'luna'], gemini: ['carbon', 'neon', 'hydrogen'] };
const pinned = [['anthropic', 'fable'], ['anthropic', 'opus'], ['openai', 'astra'], ['gemini', 'carbon'], ['gemini', 'neon']];

function version(entry, provider) {
  const slug = entry.slug.replace(`${provider}/`, '');
  if (provider === 'gemini') {
    const match = /^gemini-(\d+)(?:\.(\d+))?-([a-z][a-z0-9-]*)$/.exec(slug);
    return match && { family: match[3], major: Number(match[1]), minor: Number(match[2] || 0), dated: false };
  }
  const match = provider === 'anthropic'
    ? /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?$/.exec(slug)
    : /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z][a-z0-9-]*))?$/.exec(slug);
  if (!match) return null;
  if (provider === 'openai' && match[3] && !tiers.openai.includes(match[3])) return null;
  return provider === 'anthropic'
    ? { family: match[1], major: Number(match[2]), minor: Number(match[3] || 0), dated: Boolean(match[4]) }
    : { family: match[3] || 'default', major: Number(match[1]), minor: Number(match[2] || 0), dated: false };
}

const providerPriority = (left, right) => (left.priority ?? Number.MAX_SAFE_INTEGER) - (right.priority ?? Number.MAX_SAFE_INTEGER);
const newest = (left, right) => right.major - left.major || right.minor - left.minor || Number(left.dated) - Number(right.dated);
const tier = (family, provider) => {
  const index = tiers[provider].indexOf(family.split('-')[0]);
  return index < 0 ? tiers[provider].length : index;
};

function legacy(entry, provider) {
  const slug = entry.slug.replace(`${provider}/`, '');
  return provider === 'anthropic'
    ? /^claude-(?:instant-1|2(?:\.1)?|3(?:-\d+)?-(?:opus|sonnet|haiku))(?:-(?:\d{8}|latest))?$/.test(slug)
    : /^(?:gpt-4o(?:-.*)?|gpt-4(?:\.\d+)?(?:-.*)?|gpt-3\.5-turbo(?:-.*)?|o[134](?:-.*)?)$/.test(slug);
}

function ordered(models, provider) {
  const parsed = models.map(entry => ({ entry, version: version(entry, provider) }));
  const visible = parsed.filter(item => item.version && item.entry.visibility !== 'hide');
  const latest = new Map();
  for (const item of visible) {
    const previous = latest.get(item.version.family);
    if (!previous || newest(item.version, previous.version) < 0) latest.set(item.version.family, item);
  }
  const featured = [...latest.values()].sort((left, right) => tier(left.version.family, provider) - tier(right.version.family, provider)
    || providerPriority(left.entry, right.entry)).map(item => item.entry);
  const selected = new Set(featured);
  const unclassified = parsed.filter(item => !item.version && !legacy(item.entry, provider))
    .map(item => item.entry).sort(providerPriority);
  const unknown = new Set(unclassified);
  const remaining = parsed.filter(item => !selected.has(item.entry) && !unknown.has(item.entry)).sort((left, right) => {
    if (provider === 'anthropic' && left.version && right.version) {
      return tier(left.version.family, provider) - tier(right.version.family, provider)
        || newest(left.version, right.version) || providerPriority(left.entry, right.entry);
    }
    if (provider === 'anthropic' && Boolean(left.version) !== Boolean(right.version)) return left.version ? -1 : 1;
    return providerPriority(left.entry, right.entry);
  }).map(item => item.entry);
  const top = pinned.filter(([name]) => name === provider)
    .map(([, family]) => latest.get(family)?.entry).filter(Boolean);
  return { top, featured: featured.filter(entry => !top.includes(entry)), unclassified, remaining };
}

// Codex replaces /goal with a persistent-mode model picker when any model offers this effort level.
function withoutPersistentMode(entry) {
  if (!entry.supported_reasoning_levels) return entry;
  return { ...entry, supported_reasoning_levels: entry.supported_reasoning_levels.filter(level => level.effort !== 'persistent') };
}

export function mergeCatalogs(claude, openai) {
  const seen = new Set();
  const qualify = (models, provider) => models.map(entry => {
    const slug = entry.slug.startsWith(`${provider}/`) ? entry.slug : `${provider}/${entry.slug}`;
    if (seen.has(slug)) throw new Error(`Duplicate model in bridge catalog: ${slug}`);
    seen.add(slug);
    return { ...entry, slug, display_name: slug };
  });
  return sortCatalog([...qualify(claude.models, 'anthropic'), ...qualify(openai.models.map(withoutPersistentMode), 'openai')]);
}

export function sortCatalog(models) {
  const groups = Object.keys(tiers).map(provider =>
    ordered(models.filter(entry => entry.slug.startsWith(provider + '/')), provider));
  const other = models.filter(entry => !Object.hasOwn(tiers, entry.slug.split('/')[0]));
  const providers = Object.keys(tiers);
  const top = pinned.flatMap(([provider, family]) => groups[providers.indexOf(provider)].top
    .filter(entry => version(entry, provider).family === family));
  const sorted = ['featured', 'unclassified', 'remaining'].flatMap(key => groups.flatMap(group => group[key]));
  return { models: [...top, ...sorted, ...other].map((entry, priority) => ({ ...entry, priority })) };
}
