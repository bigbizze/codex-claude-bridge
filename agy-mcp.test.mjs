import test from 'node:test';
import assert from 'node:assert/strict';
import { acpMcpServers } from './adapters/agy/mcp.mjs';

test('acpMcpServers converts stdio servers, merges env_vars with env overrides, and skips disabled/non-local entries', () => {
  const { servers, warnings } = acpMcpServers({
    playwright: {
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest', '--extension'],
      env_vars: ['KEEP_ME', 'OVERRIDDEN', 'MISSING'],
      env: { OVERRIDDEN: 'explicit', TOKEN: 'secret' },
      environment_id: 'local',
      enabled: true,
    },
    disabled_srv: {
      command: 'npx',
      args: ['foo'],
      enabled: false,
    },
    remote_env_srv: {
      command: 'npx',
      args: ['bar'],
      environment_id: 'cloud-1',
      enabled: true,
    },
  }, { env: { KEEP_ME: 'from-env', OVERRIDDEN: 'from-env' } });

  assert.deepEqual(warnings, []);
  assert.deepEqual(servers, [{
    name: 'playwright',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '--extension'],
    env: [
      { name: 'KEEP_ME', value: 'from-env' },
      { name: 'OVERRIDDEN', value: 'explicit' },
      { name: 'TOKEN', value: 'secret' },
    ],
  }]);
});

test('acpMcpServers gates HTTP servers on capability, resolves headers, and deduplicates headers case-insensitively', () => {
  const config = {
    docs: {
      url: 'https://example.com/mcp',
      http_headers: { 'X-Static': '1', 'x-custom': 'old', authorization: 'Bearer static' },
      env_http_headers: { 'X-Env': 'ENV_HDR', 'X-Custom': 'ENV_CUSTOM' },
      bearer_token_env_var: 'API_TOK',
      enabled: true,
    },
  };

  const withoutHttp = acpMcpServers(config, { env: { ENV_HDR: 'v', ENV_CUSTOM: 'new', API_TOK: 'tok' }, http: false });
  assert.deepEqual(withoutHttp.servers, []);
  assert.equal(withoutHttp.warnings.length, 1);

  const withHttp = acpMcpServers(config, { env: { ENV_HDR: 'v', ENV_CUSTOM: 'new', API_TOK: 'tok' }, http: true });
  assert.deepEqual(withHttp.warnings, []);
  assert.deepEqual(withHttp.servers, [{
    type: 'http',
    name: 'docs',
    url: 'https://example.com/mcp',
    headers: [
      { name: 'X-Static', value: '1' },
      { name: 'X-Custom', value: 'new' },
      { name: 'Authorization', value: 'Bearer tok' },
      { name: 'X-Env', value: 'v' },
    ],
  }]);
});

test('acpMcpServers skips explicit unsupported transports such as sse instead of mislabeling them as http', () => {
  const { servers, warnings } = acpMcpServers({
    legacy_sse: { type: 'sse', url: 'https://example.com/sse', enabled: true },
  }, { http: true });

  assert.deepEqual(servers, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unsupported transport type "sse"/);
});

test('acpMcpServers warns on stdio cwd and unset bearer_token_env_var for permitted servers', () => {
  const { servers, warnings } = acpMcpServers({
    stdio_cwd: {
      command: 'node',
      args: ['srv.mjs'],
      cwd: '/tmp',
      enabled: true,
    },
    http_unset_bearer: {
      url: 'https://example.com/mcp',
      bearer_token_env_var: 'UNSET_TOKEN',
      enabled: true,
    },
  }, { env: {}, http: true });

  assert.deepEqual(servers.map(s => s.name), ['stdio_cwd', 'http_unset_bearer']);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /cwd="\/tmp"/);
  assert.match(warnings[1], /UNSET_TOKEN/);
});

test('acpMcpServers enforces fail-closed Codex tool filters without reading skipped credentials or mutating input', () => {
  const skipWarning = name =>
    `Skipped MCP server "${name}" for Gemini because Antigravity cannot enforce its Codex tool filters.`;
  const envReads = [];
  const env = new Proxy({
    ALLOWED_ENV: 'ok',
    SECRET_ENV: 'SUPER_SECRET_ENV',
    SECRET_HDR_ENV: 'SUPER_SECRET_HDR',
    SECRET_BEARER_ENV: 'SUPER_SECRET_BEARER',
  }, {
    get(target, prop) {
      envReads.push(prop);
      return target[prop];
    },
  });

  const input = {
    disabled_filtered: { command: 'node', args: ['off.mjs'], env_vars: ['SECRET_ENV'], enabled: false, disabled_tools: ['danger'] },
    remote_filtered: { url: 'https://remote.example/mcp', bearer_token_env_var: 'SECRET_BEARER_ENV', environment_id: 'cloud-1', enabled_tools: ['search'] },
    allow_absent_stdio: { command: 'node', args: ['a.mjs'], env_vars: ['ALLOWED_ENV'], enabled: true },
    allow_null_http: { url: 'https://ok.example/mcp', enabled_tools: null, disabled_tools: null, enabled: true },
    allow_empty_deny_stdio: { command: 'node', args: ['b.mjs'], disabled_tools: [], enabled: true },
    allow_null_empty_deny_http: { url: 'https://ok2.example/mcp', enabled_tools: null, disabled_tools: [], enabled: true },
    skip_empty_allow_stdio: { command: 'node', args: ['s.mjs', '--secret-arg'], cwd: '/secret/cwd', env_vars: ['SECRET_ENV'], env: { INLINE: 'SECRET_INLINE' }, enabled_tools: [], enabled: true },
    skip_allowlist_http: { url: 'https://secret.internal/mcp', http_headers: { 'X-Key': 'SECRET_STATIC_HDR' }, env_http_headers: { 'X-Env': 'SECRET_HDR_ENV' }, bearer_token_env_var: 'SECRET_BEARER_ENV', enabled_tools: ['search'], enabled: true },
    skip_denylist_stdio: { command: 'node', args: ['d.mjs'], cwd: '/secret/cwd', env_vars: ['SECRET_ENV'], disabled_tools: ['danger'], enabled: true },
    skip_both_http: { url: 'https://both.example/mcp', bearer_token_env_var: 'SECRET_BEARER_ENV', enabled_tools: ['read'], disabled_tools: ['write'], enabled: true },
    skip_nonarray_stdio: { command: 'node', args: ['m.mjs'], cwd: '/secret/cwd', env_vars: ['SECRET_ENV'], enabled_tools: 'search', enabled: true },
    skip_nonstring_http: { url: 'https://bad.example/mcp', bearer_token_env_var: 'SECRET_BEARER_ENV', disabled_tools: ['ok', 42], enabled: true },
  };
  const before = structuredClone(input);

  const { servers, warnings } = acpMcpServers(input, { env, http: true });

  assert.deepEqual(servers.map(s => s.name), [
    'allow_absent_stdio',
    'allow_null_http',
    'allow_empty_deny_stdio',
    'allow_null_empty_deny_http',
  ]);
  assert.deepEqual([...new Set(envReads)], ['ALLOWED_ENV']);
  assert.deepEqual(warnings, [
    skipWarning('skip_empty_allow_stdio'),
    skipWarning('skip_allowlist_http'),
    skipWarning('skip_denylist_stdio'),
    skipWarning('skip_both_http'),
    skipWarning('skip_nonarray_stdio'),
    skipWarning('skip_nonstring_http'),
  ]);
  const joinedWarnings = warnings.join('\n');
  for (const secret of ['SUPER_SECRET_ENV', 'SUPER_SECRET_HDR', 'SUPER_SECRET_BEARER', 'SECRET_INLINE', 'SECRET_STATIC_HDR', '--secret-arg', 'secret.internal', '/secret/cwd']) {
    assert.equal(joinedWarnings.includes(secret), false, `warning leaked ${secret}`);
  }
  assert.deepEqual(input, before);
});
