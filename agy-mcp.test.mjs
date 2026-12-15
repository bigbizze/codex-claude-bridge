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

test('acpMcpServers enforces fail-closed Codex tool filter policy across stdio and HTTP transports', () => {
  const restrictedWarning = name =>
    `Skipped MCP server "${name}" for Gemini because Antigravity cannot enforce its Codex tool filters.`;
  const invalidWarning = name =>
    `Skipped MCP server "${name}" for Gemini because its Codex tool filter configuration is invalid.`;

  const sparseList = new Array(1);
  const cases = [
    { label: 'disabled with filters', filter: { enabled: false, disabled_tools: ['danger'], enabled_tools: 'bad' }, decision: 'silent' },
    { label: 'non-local with filters', filter: { environment_id: 'cloud-1', disabled_tools: ['danger'] }, decision: 'silent' },
    { label: 'both absent', filter: {}, decision: 'allow' },
    { label: 'both null', filter: { enabled_tools: null, disabled_tools: null }, decision: 'allow' },
    { label: 'disabled_tools empty array, enabled_tools absent', filter: { disabled_tools: [] }, decision: 'allow' },
    { label: 'disabled_tools empty array, enabled_tools null', filter: { enabled_tools: null, disabled_tools: [] }, decision: 'allow' },
    { label: 'enabled_tools empty array', filter: { enabled_tools: [] }, decision: 'restricted' },
    { label: 'enabled_tools non-empty array', filter: { enabled_tools: ['search'] }, decision: 'restricted' },
    { label: 'disabled_tools non-empty array', filter: { disabled_tools: ['danger'] }, decision: 'restricted' },
    { label: 'both empty arrays', filter: { enabled_tools: [], disabled_tools: [] }, decision: 'restricted' },
    { label: 'both non-empty arrays', filter: { enabled_tools: ['read'], disabled_tools: ['write'] }, decision: 'restricted' },
    { label: 'enabled_tools non-array string', filter: { enabled_tools: 'search' }, decision: 'invalid' },
    { label: 'disabled_tools non-array object', filter: { disabled_tools: { danger: true } }, decision: 'invalid' },
    { label: 'enabled_tools boolean', filter: { enabled_tools: false }, decision: 'invalid' },
    { label: 'disabled_tools number', filter: { disabled_tools: 0 }, decision: 'invalid' },
    { label: 'enabled_tools contains non-string', filter: { enabled_tools: ['ok', 42] }, decision: 'invalid' },
    { label: 'disabled_tools contains null', filter: { disabled_tools: [null] }, decision: 'invalid' },
    { label: 'disabled_tools sparse array', filter: { disabled_tools: sparseList }, decision: 'invalid' },
    { label: 'restricted plus invalid', filter: { enabled_tools: ['read'], disabled_tools: 'bad' }, decision: 'invalid' },
    { label: 'invalid plus empty deny', filter: { enabled_tools: 123, disabled_tools: [] }, decision: 'invalid' },
  ];

  const secretTokens = [
    'SUPER_SECRET_ENV_VAL',
    'TOP_SECRET_INLINE_ENV',
    'SECRET_HEADER_VALUE',
    'SECRET_ENV_HEADER_VALUE',
    'SECRET_BEARER_TOKEN',
    '--secret-arg-value',
    'https://secret-host.internal/mcp?key=999',
  ];

  const transports = [
    {
      kind: 'stdio',
      base: {
        command: 'node',
        args: ['srv.mjs', '--secret-arg-value'],
        cwd: '/secret/cwd',
        env_vars: ['SENSITIVE_ENV'],
        env: { INLINE_SECRET: 'TOP_SECRET_INLINE_ENV' },
        enabled: true,
      },
    },
    {
      kind: 'http',
      base: {
        url: 'https://secret-host.internal/mcp?key=999',
        http_headers: { 'X-Secret': 'SECRET_HEADER_VALUE' },
        env_http_headers: { 'X-Env-Secret': 'SENSITIVE_HDR_ENV' },
        bearer_token_env_var: 'SENSITIVE_BEARER_ENV',
        enabled: true,
      },
    },
  ];

  for (const transport of transports) {
    for (const row of cases) {
      const name = `${transport.kind}_${row.label.replace(/[^a-z0-9]+/gi, '_')}`;
      const envReads = [];
      const envProxy = new Proxy({
        SENSITIVE_ENV: 'SUPER_SECRET_ENV_VAL',
        SENSITIVE_HDR_ENV: 'SECRET_ENV_HEADER_VALUE',
        SENSITIVE_BEARER_ENV: 'SECRET_BEARER_TOKEN',
      }, {
        get(target, prop) {
          envReads.push(prop);
          return target[prop];
        },
      });

      const entry = { ...transport.base, ...row.filter };
      const input = { [name]: entry };
      const snapshot = structuredClone({
        ...input,
        [name]: { ...entry, ...(row.filter.disabled_tools === sparseList ? { disabled_tools: null } : {}) },
      });

      const { servers, warnings } = acpMcpServers(input, { env: envProxy, http: true });

      if (row.decision === 'allow') {
        assert.deepEqual(servers.map(s => s.name), [name], `${transport.kind}: ${row.label}`);
        if (transport.kind === 'stdio') {
          assert.equal(warnings.length, 1, `${transport.kind}: ${row.label} keeps cwd warning`);
          assert.match(warnings[0], /cwd="\/secret\/cwd"/);
        } else {
          assert.deepEqual(warnings, [], `${transport.kind}: ${row.label}`);
        }
      } else {
        assert.deepEqual(servers, [], `${transport.kind}: ${row.label} must be omitted`);
        assert.deepEqual(envReads, [], `${transport.kind}: ${row.label} must not read credentials`);
        if (row.decision === 'silent') {
          assert.deepEqual(warnings, [], `${transport.kind}: ${row.label}`);
        } else {
          const expected = row.decision === 'restricted' ? restrictedWarning(name) : invalidWarning(name);
          assert.deepEqual(warnings, [expected], `${transport.kind}: ${row.label}`);
          for (const secret of secretTokens) {
            assert.equal(warnings[0].includes(secret), false, `warning leaked ${secret}`);
          }
        }
      }

      if (row.filter.disabled_tools !== sparseList) {
        assert.deepEqual(input, snapshot, `${transport.kind}: ${row.label} mutated input`);
      }
    }
  }
});

test('acpMcpServers keeps permitted servers when mixed with filtered and invalid siblings', () => {
  const input = {
    allowed_stdio: { command: 'node', args: ['ok.mjs'], disabled_tools: [], enabled: true },
    blocked_allowlist: { command: 'node', args: ['a.mjs'], enabled_tools: [], enabled: true },
    allowed_http: { url: 'https://example.com/mcp', enabled_tools: null, disabled_tools: null, enabled: true },
    blocked_denylist: { url: 'https://blocked.example/mcp', disabled_tools: ['delete'], enabled: true },
    malformed_http: { url: 'https://bad.example/mcp', enabled_tools: ['ok', 1], enabled: true },
  };
  const before = structuredClone(input);

  const { servers, warnings } = acpMcpServers(input, { env: {}, http: true });

  assert.deepEqual(servers.map(s => s.name), ['allowed_stdio', 'allowed_http']);
  assert.deepEqual(warnings, [
    'Skipped MCP server "blocked_allowlist" for Gemini because Antigravity cannot enforce its Codex tool filters.',
    'Skipped MCP server "blocked_denylist" for Gemini because Antigravity cannot enforce its Codex tool filters.',
    'Skipped MCP server "malformed_http" for Gemini because its Codex tool filter configuration is invalid.',
  ]);
  assert.deepEqual(input, before);
});
