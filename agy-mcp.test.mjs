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
      { name: 'X-Env', value: 'v' },
      { name: 'X-Custom', value: 'new' },
      { name: 'Authorization', value: 'Bearer tok' },
    ],
  }]);
});

test('acpMcpServers skips explicit unsupported transports such as sse instead of mislabeling them as http', () => {
  const config = {
    legacy_sse: {
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
    },
    custom_ws: {
      type: 'websocket',
      url: 'wss://example.com/mcp',
      enabled: true,
    },
  };

  const withoutSse = acpMcpServers(config, { http: true, sse: false });
  assert.deepEqual(withoutSse.servers, []);
  assert.equal(withoutSse.warnings.length, 2);
  assert.match(withoutSse.warnings[0], /SSE/);
  assert.match(withoutSse.warnings[1], /websocket/);

  const withSse = acpMcpServers(config, { http: true, sse: true });
  assert.deepEqual(withSse.servers, [{
    type: 'sse',
    name: 'legacy_sse',
    url: 'https://example.com/sse',
    headers: [],
  }]);
  assert.equal(withSse.warnings.length, 1);
  assert.match(withSse.warnings[0], /websocket/);
});

test('acpMcpServers warns on unsupported Codex fields without dropping the server', () => {
  const { servers, warnings } = acpMcpServers({
    filtered: {
      command: 'node',
      args: ['srv.mjs'],
      cwd: '/tmp',
      disabled_tools: ['danger'],
      enabled: true,
    },
    http_warn: {
      url: 'https://example.com/mcp',
      enabled_tools: ['search'],
      bearer_token_env_var: 'UNSET_TOKEN',
      enabled: true,
    },
  }, { env: {}, http: true });

  assert.equal(servers.length, 2);
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /enabled_tools\/disabled_tools/);
  assert.match(warnings[1], /cwd="\/tmp"/);
  assert.match(warnings[2], /enabled_tools\/disabled_tools/);
  assert.match(warnings[3], /UNSET_TOKEN/);
});
