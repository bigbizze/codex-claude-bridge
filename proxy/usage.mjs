// One usage shape for all providers. Usage endpoints are undocumented, so every
// reader fails closed: a missing or unknown response gives undefined, never an error.
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';

const HOUR = 3600;
const timeMs = value => {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? undefined : parsed;
};
const window = (id, usedPercent, windowSeconds, resetsAt, scope) =>
  typeof usedPercent === 'number' && Number.isFinite(usedPercent) ? { id, usedPercent, windowSeconds, resetsAt, ...(scope ? { scope } : {}) } : undefined;
const words = value => String(value ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function parseClaudeUsage(data) {
  if (!data || typeof data !== 'object' || !('five_hour' in data || 'seven_day' in data)) return undefined;
  // A null window is an inactive limit. A window in another shape is a format change.
  const main = ['five_hour', 'seven_day'].map(name => data[name]);
  if (main.some(item => item != null && !(typeof item.utilization === 'number'))) return undefined;
  const windows = [
    window('five_hour', data.five_hour?.utilization, 5 * HOUR, timeMs(data.five_hour?.resets_at)),
    window('seven_day', data.seven_day?.utilization, 7 * 24 * HOUR, timeMs(data.seven_day?.resets_at)),
    // A weekly limit for one model can block requests while the two main windows
    // are below 100%. Other kinds are unknown, so they cannot block a request.
    ...(Array.isArray(data.limits) ? data.limits : []).map(limit => {
      const scope = limit?.scope?.model?.id ?? limit?.scope?.model?.display_name;
      return scope && window(`${limit.kind}:${scope}`, limit.percent, undefined, timeMs(limit.resets_at), { model: scope });
    }),
  ].filter(Boolean);
  return { provider: 'anthropic', windows };
}

export function parseOpenAIUsage(data) {
  if (!data || typeof data !== 'object' || !('rate_limit' in data)) return undefined;
  const fromLimit = (prefix, limit) => ['primary_window', 'secondary_window'].map(name => limit?.[name] &&
    window(`${prefix}${name}`, limit[name].used_percent, limit[name].limit_window_seconds, timeMs(limit[name].reset_at)));
  // additional_rate_limits are other metered features, not Codex model requests.
  return { provider: 'openai', windows: fromLimit('', data.rate_limit).filter(Boolean) };
}

export function parseGeminiUsage(data) {
  if (!data || typeof data !== 'object' || data.command?.name !== 'usage' || !Array.isArray(data.command?.data?.groups)) return undefined;
  if (data.status !== undefined && data.status !== 'SUCCESS') return undefined;
  const groups = data.command.data.groups;
  if (!groups.length) return { provider: 'gemini', windows: [] };
  const group = groups.find(item => Array.isArray(item?.buckets) && item.buckets.some(bucket => typeof bucket?.id === 'string' && bucket.id.startsWith('gemini-')))
    ?? groups.find(item => typeof item?.name === 'string' && /^gemini\b/i.test(item.name) && Array.isArray(item.buckets));
  if (!group) return undefined;
  const windows = [];
  for (const bucket of group.buckets) {
    if (!bucket || typeof bucket !== 'object') return undefined;
    const spec = bucket.window === '5h' || bucket.id === 'gemini-5h' ? ['five_hour', 5 * HOUR]
      : bucket.window === 'weekly' || bucket.id === 'gemini-weekly' ? ['seven_day', 7 * 24 * HOUR] : undefined;
    if (!spec) continue;
    if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) return undefined;
    const usedPercent = Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100));
    const parsed = window(spec[0], usedPercent, spec[1], timeMs(bucket.reset_time));
    if (parsed) windows.push(parsed);
  }
  if (group.buckets.length && !windows.length) return undefined;
  return { provider: 'gemini', windows };
}

// A scoped window applies when each word of its model name is in the request
// model id, for example scope "Fable" and model "anthropic/claude-fable-5-1".
const applies = (item, model) => !item.scope || (model !== undefined && words(item.scope.model).every(word => words(model).includes(word)));

// A request succeeds only after every full window that applies to it resets, so
// use the latest of those resets.
export function nextReset(usage, now = Date.now(), model) {
  const resets = (usage?.windows ?? []).filter(item => item.usedPercent >= 100 && item.resetsAt > now && applies(item, model)).map(item => item.resetsAt);
  return resets.length ? Math.max(...resets) : undefined;
}

const codexLabels = {
  anthropic: { limit_name: 'Claude', metered_feature: 'claude' },
  gemini: { limit_name: 'Gemini', metered_feature: 'gemini' },
};

// Codex `additional_rate_limits` entry for `/wham/usage`.
export function codexRateLimit(usage, now = Date.now()) {
  const labels = codexLabels[usage?.provider] ?? codexLabels.anthropic;
  const codexWindow = id => {
    const item = usage.windows.find(entry => entry.id === id);
    // Codex requires reset fields in each window. An invalid window would make
    // Codex reject the whole response, including the ChatGPT limits.
    if (!item || item.resetsAt === undefined) return null;
    const resetAt = Math.floor(item.resetsAt / 1000);
    return { used_percent: Math.round(item.usedPercent), limit_window_seconds: item.windowSeconds,
      reset_at: resetAt, reset_after_seconds: Math.max(0, resetAt - Math.floor(now / 1000)) };
  };
  const limitReached = usage.windows.some(item => !item.scope && item.usedPercent >= 100 && item.resetsAt > now);
  return { ...labels,
    rate_limit: { allowed: !limitReached, limit_reached: limitReached, primary_window: codexWindow('five_hour'), secondary_window: codexWindow('seven_day') } };
}

export function findAgy(command = 'agy', pathValue = process.env.PATH ?? '') {
  for (const candidate of command.includes('/') ? [command] : pathValue.split(delimiter).filter(Boolean).map(dir => join(dir, command))) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch {}
  }
  return undefined;
}

export function readAgyUsage({ binary = 'agy', timeoutMs = 10000, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(binary, ['usage', '--json'], { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8', signal }, (error, stdout, stderr) => {
      if (error) { reject(Object.assign(error, { stderr: stderr?.trim() || undefined })); return; }
      resolve(stdout);
    });
  });
}

const updateHint = 'Claude limits in /status and Claude limit waits are off until the bridge is updated.';
const geminiUpdateHint = 'Gemini limits in /status are off until the bridge is updated.';
// 408, 429 and 5xx mean "try later". Anthropic sends `retry-after: 0` with its
// 429s, so a positive value is used only as a lower bound on the backoff.
const retryLater = status => status === 408 || status === 429 || status >= 500;
const retryAfterMs = (value, now) => {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
};

// Every bridge session runs its own Pi process, so the last good reading, the
// last attempt and the backoff are kept in one file that all sessions share.
function createStore(cacheFile, log) {
  let memory = {};
  return {
    get account() { return memory.account; },
    // A reading belongs to the login that made it, so a new token starts clean.
    read(account) {
      let state = memory;
      if (cacheFile) try { state = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch {}
      if (!state || typeof state !== 'object' || (account && state.account !== account)) return account ? { account } : {};
      return Array.isArray(state.usage?.windows) ? state : { ...state, usage: undefined };
    },
    write(state) {
      memory = state;
      if (!cacheFile) return;
      const pending = `${cacheFile}.${randomBytes(6).toString('hex')}.tmp`;
      try { writeFileSync(pending, JSON.stringify(state), { mode: 0o600 }); renameSync(pending, cacheFile); }
      catch (error) { log(`usage cache not written: ${error.message}`); rmSync(pending, { force: true }); }
    },
    summary(now) {
      const { at, backoffUntil, failure } = this.read(memory.account);
      const paused = backoffUntil > now();
      return { at: at ?? null, backoffUntil: paused ? backoffUntil : null, failure: paused ? failure : null };
    },
  };
}

// A network failure is temporary. A changed format or a moved endpoint stays
// until the bridge is updated, so it goes to `warn`. A rejected credential needs
// a new login, not an update.
export function createUsage({ claudeToken, cacheFile, geminiUsage, geminiCacheFile, fetchImpl = fetch, ttlMs = 60000, minIntervalMs = 30000, staleMs = 10 * 60000,
  backoffMs = 60000, maxBackoffMs = 15 * 60000, timeoutMs = 5000, now = Date.now, log = () => {}, warn = () => {} } = {}) {
  const get = async (url, headers, parse, name, effect, failed = () => {}) => {
    let response;
    try {
      response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) { log(`usage request failed: ${new URL(url).host} ${error.message}`); return undefined; }
    if (!response.ok) {
      failed(response);
      if (response.status === 401 || response.status === 403) log(`usage request not authorized: ${new URL(url).host} ${response.status}`);
      else if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) warn(`${name} usage endpoint returned HTTP ${response.status}. ${effect}`);
      else log(`usage request failed: ${new URL(url).host} ${response.status}`);
      return undefined;
    }
    let parsed;
    try { parsed = parse(await response.json()); } catch {}
    if (!parsed) warn(`${name} usage format changed. ${effect}`);
    return parsed;
  };
  const claudeStore = createStore(cacheFile, log);
  const geminiStore = createStore(geminiCacheFile, log);
  let claudeInFlight;
  let geminiInFlight;
  return {
    // One shared request and a short cache, because `/status`, `--check` and
    // several limit waits can ask at the same time. A fresh read still waits
    // `minIntervalMs` after the last attempt by any session. If a read fails or
    // is skipped, the last good reading from the past 10 minutes is used; its
    // old resets are ignored by `nextReset`.
    claude({ fresh = false } = {}) {
      if (!claudeToken) return Promise.resolve(undefined);
      if (claudeInFlight) return claudeInFlight;
      claudeInFlight = (async () => {
        const token = await claudeToken().catch(() => undefined);
        // API keys have no subscription usage.
        if (typeof token !== 'string' || token.startsWith('sk-ant-api')) return undefined;
        const account = createHash('sha256').update(token).digest('hex').slice(0, 16);
        const state = claudeStore.read(account);
        const time = now();
        const stale = state.usage && time - state.at < staleMs ? state.usage : undefined;
        if (!fresh && state.usage && time - state.at < ttlMs) return state.usage;
        if (time < (state.backoffUntil ?? 0)) { log(`usage request skipped: backing off after HTTP ${state.failure}`); return stale; }
        if (time - (state.attemptAt ?? 0) < minIntervalMs) return stale;
        claudeStore.write({ ...state, attemptAt: time });
        let failure;
        const usage = await get('https://api.anthropic.com/api/oauth/usage', { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
          parseClaudeUsage, 'Claude', updateHint, response => { failure = response; });
        if (usage) {
          claudeStore.write({ account, at: now(), usage, attemptAt: time });
          return usage;
        }
        const latest = claudeStore.read(account);
        if (failure && retryLater(failure.status)) {
          const failures = (latest.failures ?? 0) + 1;
          const wait = Math.max(retryAfterMs(failure.headers.get('retry-after'), now()), Math.min(maxBackoffMs, backoffMs * 2 ** (failures - 1)));
          claudeStore.write({ ...latest, attemptAt: time, failures, failure: failure.status, backoffUntil: now() + wait });
        }
        return latest.usage && now() - latest.at < staleMs ? latest.usage : undefined;
      })().finally(() => { claudeInFlight = undefined; });
      return claudeInFlight;
    },
    // For `--check`: when the last good reading is from, and whether reads are
    // paused after a rate limit.
    claudeState() { return claudeStore.summary(now); },
    // Reads Gemini quota via `agy usage --json`, sharing the cache across
    // sessions because each invocation spawns the CLI and queries Google.
    gemini({ fresh = false } = {}) {
      if (!geminiUsage) return Promise.resolve(undefined);
      if (geminiInFlight) return geminiInFlight;
      geminiInFlight = (async () => {
        const state = geminiStore.read();
        const time = now();
        const stale = state.usage && time - state.at < staleMs ? state.usage : undefined;
        if (!fresh && state.usage && time - state.at < ttlMs) return state.usage;
        if (time < (state.backoffUntil ?? 0)) { log(`usage request skipped: backing off after agy ${state.failure}`); return stale; }
        if (time - (state.attemptAt ?? 0) < minIntervalMs) return stale;
        geminiStore.write({ ...state, attemptAt: time });
        let raw;
        try { raw = await geminiUsage(); } catch (error) {
          if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return stale;
          if (error?.code === 'ENOENT') { log('usage request skipped: agy executable not found'); return undefined; }
          const reason = error?.killed ? 'timeout' : typeof error?.code === 'number' ? `exit ${error.code}` : (error?.code || error?.message || 'error');
          log(`usage request failed: agy ${error?.stderr || error?.message || reason}`);
          const latest = geminiStore.read();
          const failures = (latest.failures ?? 0) + 1;
          const wait = Math.min(maxBackoffMs, backoffMs * 2 ** (failures - 1));
          geminiStore.write({ ...latest, attemptAt: time, failures, failure: reason, backoffUntil: now() + wait });
          return latest.usage && now() - latest.at < staleMs ? latest.usage : undefined;
        }
        let data;
        try { data = typeof raw === 'string' ? JSON.parse(raw.trim()) : raw; } catch {}
        if (data && typeof data === 'object' && data.status !== undefined && data.status !== 'SUCCESS') {
          const reason = `status ${data.status}`;
          log(`usage request failed: agy ${reason}`);
          const latest = geminiStore.read();
          const failures = (latest.failures ?? 0) + 1;
          const wait = Math.min(maxBackoffMs, backoffMs * 2 ** (failures - 1));
          geminiStore.write({ ...latest, attemptAt: time, failures, failure: reason, backoffUntil: now() + wait });
          return latest.usage && now() - latest.at < staleMs ? latest.usage : undefined;
        }
        const usage = parseGeminiUsage(data);
        if (!usage) {
          warn(`Gemini usage format changed. ${geminiUpdateHint}`);
          const latest = geminiStore.read();
          return latest.usage && now() - latest.at < staleMs ? latest.usage : undefined;
        }
        geminiStore.write({ at: now(), usage, attemptAt: time });
        return usage;
      })().finally(() => { geminiInFlight = undefined; });
      return geminiInFlight;
    },
    geminiState() { return geminiStore.summary(now); },
    // Uses the ChatGPT credentials of the request that hit the limit. API-key
    // accounts have no ChatGPT usage endpoint.
    openai(requestHeaders, { baseUrl = 'https://chatgpt.com/backend-api' } = {}) {
      if (typeof requestHeaders.authorization !== 'string' || typeof requestHeaders['chatgpt-account-id'] !== 'string') return Promise.resolve(undefined);
      const headers = { authorization: requestHeaders.authorization, 'chatgpt-account-id': requestHeaders['chatgpt-account-id'] };
      for (const name of ['originator', 'user-agent']) if (typeof requestHeaders[name] === 'string') headers[name] = requestHeaders[name];
      return get(`${baseUrl}/wham/usage`, headers, parseOpenAIUsage, 'ChatGPT',
        'OpenAI limit waits use only the reset time in the limit error until the bridge is updated.');
    },
  };
}
