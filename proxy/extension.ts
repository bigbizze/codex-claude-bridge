import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createBridge, createCodec } from './bridge.mjs';
import { createUsage, findAgy, readAgyUsage } from './usage.mjs';
import { waitPolicy, parseDuration } from './limits.mjs';
import { createBackend } from './backend.mjs';
import { createWarnings } from '../warnings.mjs';

const listen = (server: any) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

export default function (pi: any) {
  let bridge: ReturnType<typeof createBridge> | undefined;
  let backend: ReturnType<typeof createBackend> | undefined;
  const shutdown = new AbortController();
  pi.on('session_start', async (_event: unknown, ctx: any) => {
    const token = process.env.CODEX_PI_BRIDGE_TOKEN;
    const keyFile = process.env.CODEX_PI_STATE_KEY_FILE;
    if (!token || !keyFile) throw new Error('Start this extension through codex-claude.');
    const openaiCatalogFile = process.env.CODEX_PI_OPENAI_CATALOG;
    const openaiCatalog = openaiCatalogFile ? JSON.parse(readFileSync(openaiCatalogFile, 'utf8')) : { models: [] };
    const log = process.env.CODEX_PI_DEBUG ? (line: string) => console.error(`[pi-codex] ${line}`) : () => {};
    const warn = createWarnings(process.env.CODEX_PI_WARNINGS_FILE, log);
    if (process.env.CODEX_BRIDGE_WAIT_MAX && parseDuration(process.env.CODEX_BRIDGE_WAIT_MAX) === undefined) {
      warn(`CODEX_BRIDGE_WAIT_MAX="${process.env.CODEX_BRIDGE_WAIT_MAX}" is not valid, so the default of 6h was used. Use a number with s, m or h, for example 90m.`);
    }
    const agyBinary = process.env.CODEX_BRIDGE_GEMINI === '0' ? undefined : findAgy();
    const geminiUsage = agyBinary ? () => readAgyUsage({ binary: agyBinary, signal: shutdown.signal }) : undefined;
    const usageReader = createUsage({ claudeToken: () => ctx.modelRegistry.getApiKeyForProvider('anthropic'),
      cacheFile: join(dirname(keyFile), 'claude-usage.json'), geminiUsage,
      geminiCacheFile: join(dirname(keyFile), 'gemini-usage.json'), log, warn });
    bridge = createBridge({ registry: ctx.modelRegistry, token, codec: createCodec(readFileSync(keyFile)), usageReader, limitPolicy: waitPolicy(),
      ledgerDir: join(dirname(keyFile), 'threads'), warn,
      openai: openaiCatalogFile ? { catalog: openaiCatalog } : undefined });
    await listen(bridge.server);
    let backendPort;
    if (process.env.CODEX_PI_TLS_KEY && process.env.CODEX_PI_TLS_CERT && process.env.CODEX_PI_BACKEND_SECRET) {
      backend = createBackend({ key: readFileSync(process.env.CODEX_PI_TLS_KEY), cert: readFileSync(process.env.CODEX_PI_TLS_CERT),
        secret: process.env.CODEX_PI_BACKEND_SECRET, usageReader, log, warn });
      await listen(backend);
      const address = backend.address();
      backendPort = typeof address === 'object' && address?.port;
    }
    const address = bridge.server.address();
    const readyFile = process.env.CODEX_PI_READY_FILE!;
    writeFileSync(readyFile + '.tmp', JSON.stringify({ port: typeof address === 'object' && address?.port, backendPort,
      catalog: bridge.models() }), { mode: 0o600 });
    renameSync(readyFile + '.tmp', readyFile);
  });
  pi.on('session_shutdown', async () => {
    shutdown.abort();
    bridge?.close();
    backend?.closeAllConnections();
    backend?.close();
  });
}
