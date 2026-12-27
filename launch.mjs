import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, chmodSync, mkdtempSync, rmSync, existsSync, linkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join } from 'node:path';
import { createLocalCertificates } from './certs.mjs';
import { codexClient } from './adapters/codex/client.mjs';
import { createDiagnostics, readWarnings } from './warnings.mjs';
import { stopProcessGroup } from './session/process-group.mjs';
import { stockCodex } from './session/stock.mjs';
import { shimLaunch } from './session/router.mjs';
import { hasTrustDecision } from './session/folder-trust.mjs';
import { validatePolicy } from './session/launch-policy.mjs';
import { discoverGemini, startGemini, withGeminiModels } from './adapters/agy/models.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const model = process.env.CODEX_CLAUDE_MODEL || 'anthropic/claude-opus-5-6';
const userArgs = process.argv.slice(2);
const children = [];
let runtimeDir;
let codex;
let closing;
let warningsFile;
let closeShim;

function child(command, args, options) {
  const process = spawn(command, args, options);
  const result = new Promise((resolve, reject) => {
    process.once('error', reject);
    process.once('exit', (code, signal) => resolve(signal ? 128 + (signal === 'SIGINT' ? 2 : 15) : code ?? 1));
  });
  // Avoid unhandled rejections if startup fails before the caller awaits result.
  result.catch(() => {});
  const entry = { process, result, detached: options.detached };
  children.push(entry);
  return entry;
}

async function cleanup() {
  if (closing) return closing;
  closing = (async () => {
    if (closeShim) await closeShim();
    for (const entry of [...children].reverse()) {
      if (entry.detached) {
        await stopProcessGroup(entry.process.pid).catch(error => console.error(error.message));
        await entry.result.catch(() => {});
        continue;
      }
      if (entry.process.exitCode !== null || entry.process.signalCode !== null) continue;
      entry.process.kill('SIGTERM');
      const timer = setTimeout(() => entry.process.kill('SIGKILL'), 2000);
      await entry.result.catch(() => {});
      clearTimeout(timer);
    }
    if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
  })();
  return closing;
}
function printWarnings(warnings) {
  if (warnings.length) console.error(`codex-claude-bridge warnings:\n${warnings.map(line => `  - ${line}`).join('\n')}`);
}
for (const [signal, code] of [['SIGHUP', 129], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    const warnings = readWarnings(warningsFile);
    cleanup().then(() => { printWarnings(warnings); process.exit(code); });
  });
}
process.on('SIGINT', () => { if (!codex) cleanup().then(() => process.exit(130)); });

async function main() {
  const stock = stockCodex();
  const stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'codex-claude-bridge');
  if (userArgs.length === 1 && ['--version', '-V', '--help', '-h'].includes(userArgs[0])) {
    if (['--help', '-h'].includes(userArgs[0])) console.log('Bridge check: codex-claude --check');
    codex = child(stock, userArgs, { stdio: 'inherit' });
    return codex.result;
  }
  if (!model.startsWith('anthropic/')) throw new Error('CODEX_CLAUDE_MODEL must name an anthropic/ model.');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const keyFile = join(stateDir, 'reasoning.key');
  if (!existsSync(keyFile)) {
    const pendingKey = join(stateDir, `reasoning-${randomBytes(12).toString('hex')}.tmp`);
    try {
      writeFileSync(pendingKey, randomBytes(32), { flag: 'wx', mode: 0o600 });
      try { linkSync(pendingKey, keyFile); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { rmSync(pendingKey, { force: true }); }
  }
  if (readFileSync(keyFile).length !== 32) throw new Error('The bridge reasoning key must contain 32 bytes.');
  chmodSync(keyFile, 0o600);
  runtimeDir = mkdtempSync(join(tmpdir(), 'codex-claude-'));
  const nativeModels = child(stock, ['-c', 'model_provider="openai"', 'debug', 'models', '--bundled'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let nativeCatalogText = '';
  let nativeCatalogError = '';
  nativeModels.process.stdout.on('data', chunk => { nativeCatalogText += chunk; });
  nativeModels.process.stderr.on('data', chunk => { nativeCatalogError += chunk; });
  if (await nativeModels.result !== 0) throw new Error(`Cannot load OpenAI models: ${nativeCatalogError}`);
  const nativeCatalog = JSON.parse(nativeCatalogText);
  const openaiCatalog = { models: Array.isArray(nativeCatalog) ? nativeCatalog : nativeCatalog.models };
  if (!Array.isArray(openaiCatalog.models) || !openaiCatalog.models.length) throw new Error('Codex returned an empty OpenAI model catalog.');
  const openaiCatalogFile = join(runtimeDir, 'openai-models.json');
  writeFileSync(openaiCatalogFile, JSON.stringify(openaiCatalog), { mode: 0o600 });
  const token = randomBytes(32).toString('hex');
  // The proxy secret is in the Codex command line, which other local users can
  // read, so it must not be the bridge token.
  const backendSecret = randomBytes(32).toString('hex');
  const readyFile = join(runtimeDir, 'ready.json');
  warningsFile = join(runtimeDir, 'warnings.log');
  const env = { ...process.env, CODEX_PI_BRIDGE_TOKEN: token, CODEX_PI_STATE_KEY_FILE: keyFile, CODEX_PI_READY_FILE: readyFile, CODEX_PI_OPENAI_CATALOG: openaiCatalogFile,
    CODEX_PI_WARNINGS_FILE: warningsFile, CODEX_PI_BACKEND_SECRET: backendSecret };
  // Claude and Gemini limits in /status need a local HTTPS ChatGPT backend. Without
  // openssl the bridge still works, and /status shows ChatGPT limits only.
  let certificates;
  if (process.env.CODEX_BRIDGE_STATUS !== '0') {
    try { certificates = await createLocalCertificates(runtimeDir); }
    catch (error) { console.error(`Claude and Gemini limits will not show in /status: cannot create a local certificate (${error.code === 'ENOENT' ? 'openssl is not installed' : error.message}).`); }
  }
  if (certificates) Object.assign(env, { CODEX_PI_TLS_KEY: certificates.key, CODEX_PI_TLS_CERT: certificates.cert });
  const pi = child('pi', ['--mode', 'rpc', '--no-session', '--no-extensions', '-e', join(here, 'proxy', 'extension.ts'),
    '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-tools', '--model', model],
    { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  const diagnostics = createDiagnostics({ debug: Boolean(process.env.CODEX_PI_DEBUG) });
  pi.process.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); diagnostics(chunk); });
  pi.process.stdout.resume();
  let ready;
  const deadline = Date.now() + 30000;
  while (!ready) {
    if (Date.now() > deadline) throw new Error(`Pi bridge startup timed out. ${errors}`);
    if (pi.process.exitCode !== null || pi.process.signalCode !== null) throw new Error(`Pi exited before bridge startup. ${errors}`);
    try { ready = JSON.parse(readFileSync(readyFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!ready) await Promise.race([new Promise(resolve => setTimeout(resolve, 100)), pi.result.then(() => { throw new Error(`Pi exited before bridge startup. ${errors}`); })]);
  }
  if (!ready.catalog.models.some(item => item.slug === model)) throw new Error(`${model} is unavailable. Run pi and /login anthropic.`);
  if (ready.backendPort) {
    env.CODEX_CA_CERTIFICATE = certificates.ca;
  }
  delete env.CODEX_PI_TLS_KEY; delete env.CODEX_PI_TLS_CERT; delete env.CODEX_PI_BACKEND_SECRET;
  const catalogFile = join(runtimeDir, 'models.json');
  writeFileSync(catalogFile, JSON.stringify(ready.catalog), { mode: 0o600 });
  const config = [
    '-c', 'model_provider="pi_claude"',
    '-c', 'model_providers.pi_claude.name="Pi Claude"',
    '-c', `model_providers.pi_claude.base_url="http://127.0.0.1:${ready.port}/v1"`,
    '-c', 'model_providers.pi_claude.wire_api="responses"',
    '-c', 'model_providers.pi_claude.requires_openai_auth=true',
    '-c', 'model_providers.pi_claude.env_http_headers={"x-codex-bridge-token"="CODEX_PI_BRIDGE_TOKEN"}',
    '-c', 'model_providers.pi_claude.supports_websockets=false',
    '-c', `model_catalog_json=${JSON.stringify(catalogFile)}`,
    '-c', 'model_reasoning_effort="medium"',
    '-c', 'web_search="disabled"',
    ...(ready.backendPort ? ['-c', `chatgpt_base_url="https://localhost:${ready.backendPort}/${backendSecret}/backend-api/"`] : []),
  ];
  if (userArgs.length === 1 && userArgs[0] === '--check') {
    const health = await fetch(`http://127.0.0.1:${ready.port}/health`, { headers: { authorization: `Bearer ${token}` } });
    if (!health.ok) throw new Error('Bridge health check failed.');
    const check = child(stock, [...config, '-m', model, 'debug', 'models'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let stderr = '';
    check.process.stdout.on('data', chunk => { output += chunk; });
    check.process.stderr.on('data', chunk => { stderr += chunk; });
    if (await check.result !== 0) throw new Error(`Codex catalog check failed: ${stderr}`);
    const parsed = JSON.parse(output);
    const entry = (Array.isArray(parsed) ? parsed : parsed.models).find(item => item.slug === model);
    if (!entry) throw new Error('Codex did not load the Claude catalog.');
    const missing = openaiCatalog.models.filter(item => !(Array.isArray(parsed) ? parsed : parsed.models).some(loaded => loaded.slug === `openai/${item.slug}`));
    if (missing.length) throw new Error(`Codex did not load OpenAI models: ${missing.map(item => item.slug).join(', ')}`);
    console.log(`Ready: ${model}; medium effort; context ${entry.context_window}; ${openaiCatalog.models.length} OpenAI models; authenticated loopback proxy.`);
    return await checkUsage(ready, token, config, env) ? 0 : 1;
  }
  if (userArgs[0] === '--serve') {
    const path = userArgs[1];
    const fullAccessDefault = userArgs.length === 3 && userArgs[2] === '--yolo';
    if ((!fullAccessDefault && userArgs.length !== 2) || !path || !isAbsolute(path)) throw new Error('Usage: --serve /absolute/path/to/socket [--yolo]');
    const gemini = process.env.CODEX_BRIDGE_GEMINI === '0' ? { families: [] } : await startGemini(join(stateDir, 'gemini-models.json'));
    if (gemini.families.length) writeFileSync(catalogFile, JSON.stringify(withGeminiModels(ready.catalog, gemini.families, gemini.images)), { mode: 0o600 });
    const nativePath = join(runtimeDir, 'native.sock');
    const defaults = fullAccessDefault ? ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'] : [];
    const native = child(stock, ['--no-daemon', ...config, '-m', model, ...defaults, 'app-server', '--listen', 'unix://' + nativePath],
      { env, detached: true, stdio: ['ignore', 'ignore', 'inherit'] });
    const stopped = Promise.race([native.result, pi.result]).then(code => {
      if (closing) return code;
      throw new Error('Shared service backend exited with code ' + code);
    });
    stopped.catch(() => {});
    const deadline = Date.now() + 30000;
    while (!existsSync(nativePath)) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the native app-server socket');
      await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 50))]);
    }
    const { listenSharedService } = await import('./session/shared-service.mjs');
    closeShim = await listenSharedService(path, nativePath, { env, fullAccessDefault, gemini, writerGroup: native.process.pid, captureUrl: `http://127.0.0.1:${ready.port}` });
    console.error('Shared app-server listening on ' + path);
    return stopped;
  }
  const overrides = shimLaunch(userArgs, process.env.CODEX_BRIDGE_GEMINI !== '0',
    process.stdin.isTTY && process.stdout.isTTY, model);
  let args = [...config, '-c', `model=${JSON.stringify(model)}`, ...userArgs];
  const gemini = overrides && await discoverGemini().catch(error => { if (process.env.CODEX_PI_DEBUG) console.error(error.message); });
  if (gemini?.families?.length) {
    writeFileSync(catalogFile, JSON.stringify(withGeminiModels(ready.catalog, gemini.families, gemini.images)), { mode: 0o600 });
    const { listenShim } = await import('./session/shim.mjs');
    const socket = join(runtimeDir, 'rpc.sock');
    closeShim = await listenShim(socket, ['--no-daemon', ...config, ...overrides.backend, 'app-server', '--stdio'],
      { env, cwd: overrides.cwd, gemini, explicitModel: overrides.explicitModel, captureUrl: `http://127.0.0.1:${ready.port}`, logFile: join(runtimeDir, 'app-server.log'),
        launch: overrides.policy && { settings: validatePolicy(overrides.policy), sandbox: overrides.policy.sandbox } }, stock);
    const client = [...overrides.client];
    if (client[0] === '-m' && !userArgs.some(arg => arg === '-m' || arg === '--model') && !process.env.CODEX_CLAUDE_MODEL) {
      try {
        const choice = JSON.parse(readFileSync(join(stateDir, 'gemini-default.json'), 'utf8'));
        if (gemini.families.some(family => family.model === choice.model)) client[1] = choice.model;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // With -C, the TUI asks whether to trust the folder, but refuses /resume for sessions from other folders.
    const askTrust = overrides.canAskTrust && !hasTrustDecision(await readProjects(config, env), process.cwd());
    args = ['--remote', `unix://${socket}`, ...(askTrust ? ['-C', process.cwd()] : []), ...client];
  } else if (overrides && process.env.CODEX_PI_DEBUG) {
    console.error('agy acp initialization unavailable. Starting Codex directly.');
  }
  codex = child(stock, args, { env, stdio: 'inherit' });
  // If Pi fails during the session, terminate the client instead of leaving it retrying a dead port.
  pi.result.then(() => { if (!closing && codex.process.exitCode === null) codex.process.kill('SIGTERM'); });
  return codex.result;
}

async function readProjects(config, env) {
  const client = codexClient(config, { env });
  try {
    await client.initialize();
    return (await client.call('config/read', { includeLayers: false })).config.projects;
  } catch (error) { console.error('Cannot check folder trust: ' + error.message); }
  finally { await client.close(); }
}

// Reads usage only. It makes no model request, so it uses no model quota.
async function checkUsage(ready, token, config, env) {
  const percent = window => window ? `${Math.round(window.usedPercent)}%` : 'none';
  const usage = await fetch(`http://127.0.0.1:${ready.port}/usage`, { headers: { authorization: `Bearer ${token}` } }).then(response => response.json());
  const clock = time => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const claude = usage.claude?.windows ?? [];
  const state = usage.claudeState;
  const limited = state?.backoffUntil ? ` Anthropic's usage endpoint returned HTTP ${state.failure}; next read after ${clock(state.backoffUntil)}.` : '';
  console.log(usage.claude
    ? `Claude usage: OK; 5-hour ${percent(claude.find(item => item.id === 'five_hour'))}, weekly ${percent(claude.find(item => item.id === 'seven_day'))}`
      + `${state?.at ? ` (read at ${clock(state.at)})` : ''}.${limited}`
    : `Claude usage: unavailable.${limited}`);
  if (process.env.CODEX_BRIDGE_GEMINI === '0') console.log('Gemini usage: off (CODEX_BRIDGE_GEMINI=0).');
  else if (!usage.gemini && !usage.geminiState) console.log('Gemini usage: off (agy not installed).');
  else {
    const gemini = usage.gemini?.windows ?? [];
    const geminiState = usage.geminiState;
    const geminiLimited = geminiState?.backoffUntil ? ` agy usage failed (${geminiState.failure}); next read after ${clock(geminiState.backoffUntil)}.` : '';
    console.log(usage.gemini
      ? `Gemini usage: OK; 5-hour ${percent(gemini.find(item => item.id === 'five_hour'))}, weekly ${percent(gemini.find(item => item.id === 'seven_day'))}`
        + `${geminiState?.at ? ` (read at ${clock(geminiState.at)})` : ''}.${geminiLimited}`
      : `Gemini usage: unavailable.${geminiLimited}`);
  }
  if (!ready.backendPort) console.log('/status proxy: off (CODEX_BRIDGE_STATUS=0 or no openssl).');
  else {
    const client = codexClient(config, { env });
    try {
      await client.initialize();
      const limits = await client.call('account/rateLimits/read');
      const byId = Object.entries(limits.rateLimitsByLimitId ?? {});
      const claudeShown = byId.some(([id, item]) => id === 'claude' || item?.limitName === 'Claude');
      const geminiShown = byId.some(([id, item]) => id === 'gemini' || item?.limitName === 'Gemini');
      const missing = [
        usage.claude?.windows.length && !claudeShown && 'Claude',
        usage.gemini?.windows.length && !geminiShown && 'Gemini',
      ].filter(Boolean);
      if (missing.length) {
        console.log(`/status proxy: Codex did not read the ${missing.join(' and ')} row. Codex changed how it reads limits; the bridge needs an update.`);
        return false;
      }
      const rows = [claudeShown && 'Claude row shown', geminiShown && 'Gemini row shown'].filter(Boolean);
      console.log(`/status proxy: OK; ChatGPT limits read${rows.length ? `; ${rows.join('; ')}` : ''}.`);
    } catch (error) {
      console.log(`/status proxy: ChatGPT limits not read (${error.message}). API-key accounts have no ChatGPT limits.`);
    } finally { await client.close(); }
  }
  return readWarnings(warningsFile).length === 0;
}

try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  const warnings = readWarnings(warningsFile);
  await cleanup();
  printWarnings(warnings);
}
