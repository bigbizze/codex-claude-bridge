function setHeader(headers, name, value) {
  const lower = name.toLowerCase();
  for (const existing of headers.keys()) {
    if (existing.toLowerCase() === lower) headers.delete(existing);
  }
  headers.set(name, value);
}

export function acpMcpServers(codexMcpServers, { env = process.env, http = false, sse = false } = {}) {
  const servers = [];
  const warnings = [];
  if (!codexMcpServers || typeof codexMcpServers !== 'object') return { servers, warnings };

  for (const [name, entry] of Object.entries(codexMcpServers)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.enabled === false) continue;
    if (entry.environment_id && entry.environment_id !== 'local') continue;

    const explicitType = typeof entry.type === 'string' && entry.type ? entry.type : null;

    if (typeof entry.command === 'string' && entry.command) {
      if (explicitType && explicitType !== 'stdio') {
        warnings.push(`Skipping MCP server "${name}": unsupported transport type "${explicitType}".`);
        continue;
      }
      if (entry.enabled_tools?.length || entry.disabled_tools?.length) {
        warnings.push(`MCP server "${name}" has enabled_tools/disabled_tools in Codex config; Antigravity does not enforce per-tool MCP filters.`);
      }
      const mergedEnv = new Map();
      for (const varName of entry.env_vars ?? []) {
        if (typeof varName === 'string' && env[varName] !== undefined) {
          mergedEnv.set(varName, String(env[varName]));
        }
      }
      for (const [key, value] of Object.entries(entry.env ?? {})) {
        if (value != null) mergedEnv.set(key, String(value));
      }
      if (entry.cwd) {
        warnings.push(`MCP server "${name}" sets cwd="${entry.cwd}" in Codex config; ACP stdio servers use the session cwd instead.`);
      }
      servers.push({
        name,
        command: entry.command,
        args: Array.isArray(entry.args) ? entry.args.map(String) : [],
        env: [...mergedEnv.entries()].map(([envName, value]) => ({ name: envName, value })),
      });
    } else if (typeof entry.url === 'string' && entry.url) {
      const transport = explicitType ?? 'http';
      if (transport === 'http') {
        if (!http) {
          warnings.push(`Skipping HTTP MCP server "${name}": Antigravity does not advertise HTTP MCP support.`);
          continue;
        }
      } else if (transport === 'sse') {
        if (!sse) {
          warnings.push(`Skipping SSE MCP server "${name}": Antigravity does not advertise SSE MCP support.`);
          continue;
        }
      } else {
        warnings.push(`Skipping MCP server "${name}": unsupported transport type "${transport}".`);
        continue;
      }
      if (entry.enabled_tools?.length || entry.disabled_tools?.length) {
        warnings.push(`MCP server "${name}" has enabled_tools/disabled_tools in Codex config; Antigravity does not enforce per-tool MCP filters.`);
      }
      const headers = new Map();
      for (const [key, value] of Object.entries(entry.http_headers ?? {})) {
        if (value != null) setHeader(headers, key, String(value));
      }
      for (const [key, varName] of Object.entries(entry.env_http_headers ?? {})) {
        if (typeof varName === 'string' && env[varName] !== undefined) {
          setHeader(headers, key, String(env[varName]));
        }
      }
      if (typeof entry.bearer_token_env_var === 'string' && entry.bearer_token_env_var) {
        const token = env[entry.bearer_token_env_var];
        if (token !== undefined) setHeader(headers, 'Authorization', `Bearer ${token}`);
        else warnings.push(`MCP server "${name}" bearer_token_env_var "${entry.bearer_token_env_var}" is not set.`);
      }
      servers.push({
        type: transport,
        name,
        url: entry.url,
        headers: [...headers.entries()].map(([headerName, value]) => ({ name: headerName, value })),
      });
    } else if (explicitType) {
      warnings.push(`Skipping MCP server "${name}": unsupported transport type "${explicitType}".`);
    }
  }
  return { servers, warnings };
}
