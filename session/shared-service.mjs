import { once } from 'node:events';
import { chmod, lstat, realpath, rm, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { hasTrustDecision } from './folder-trust.mjs';
import { validatePolicy } from './launch-policy.mjs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws';

import { sharedGeminiRuntime } from './control.mjs';
import { routeCodex } from '../adapters/codex/index.mjs';

export async function listenSharedService(requestedPath, nativePath, options = {}) {
  // Use the real folder path, so lease paths stay the same when a restart names the folder through a symlink.
  const path = join(await realpath(dirname(requestedPath)), basename(requestedPath));
  const directory = await stat(dirname(path));
  if (directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw new Error('The public socket needs a private directory owned by the current user.');
  }
  // Only one service may remove and bind sockets in this directory. SQLite holds an exclusive
  // POSIX lock on a file in the private directory, on Linux and macOS. The kernel releases it
  // when the process dies, so a killed service never leaves this lock behind.
  const lock = new DatabaseSync(join(dirname(path), 'service.lock'), { timeout: 0 });
  try { lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE'); }
  catch (error) {
    lock.close();
    if (error.errcode === 5) throw new Error('Another bridge service is running in ' + dirname(path));
    throw error;
  }
  const shared = sharedGeminiRuntime(nativePath);
  try {
    const close = await listen(path, nativePath, { ...options, shared }, true);
    return async () => {
      try { await close(); await shared.close(); } finally { lock.close(); }
    };
  } catch (error) {
    try { await shared.close(); } finally { lock.close(); }
    throw error;
  }
}

// A killed service leaves its socket files behind, and systemd keeps the runtime
// directory across restarts. Remove only a socket that nothing listens on.
async function removeStaleSocket(path) {
  let info;
  try { info = await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!info.isSocket()) throw new Error('A file that is not a socket is at ' + path);
  const probe = createConnection(path);
  try {
    await once(probe, 'connect');
    throw new Error('Another service is listening on ' + path);
  } catch (error) {
    if (!['ECONNREFUSED', 'ENOENT'].includes(error.code)) throw error;
  } finally { probe.destroy(); }
  await rm(path, { force: true });
}

async function readProjects(nativePath) {
  const client = new WebSocket('ws+unix://' + nativePath + ':/', { handshakeTimeout: 3000 });
  const timer = setTimeout(() => client.terminate(), 3000);
  try {
    return await new Promise((resolve, reject) => {
      client.on('error', reject);
      client.on('close', () => reject(new Error('Codex did not return its project list')));
      client.on('open', () => client.send(JSON.stringify({ id: 1, method: 'initialize',
        params: { clientInfo: { name: 'codex-claude-bridge', version: '1' } } })));
      client.on('message', data => {
        const { id, result, error } = JSON.parse(data.toString());
        if (error) reject(new Error(error.message));
        else if (id === 1) {
          client.send(JSON.stringify({ method: 'initialized', params: {} }));
          client.send(JSON.stringify({ id: 2, method: 'config/read', params: { includeLayers: false } }));
        } else if (id === 2) resolve(result.config.projects);
      });
    });
  } finally { clearTimeout(timer); client.terminate(); }
}

async function listen(path, nativePath, serviceOptions, allowLaunch) {
  const server = createServer((_request, response) => response.writeHead(404).end());
  const leases = new Set();
  // Lease sockets live next to the public socket under a launcher-chosen ID, so their paths stay the same
  // across a service restart. Remote TUIs reconnect to the same path when their launcher renews the lease.
  const byId = new Map();
  const sockets = new WebSocketServer({ server });
  // A lease that fails to bind is refused. It must not stop the service.
  sockets.on('error', () => {});
  sockets.on('connection', (client, req) => {
    if (allowLaunch && req.url === '/launch') {
      const closed = once(client, 'close').catch(() => {});
      const refuse = error => client.close(1008, Buffer.from(error.message).subarray(0, 120).toString('utf8'));
      client.once('message', data => {
        let id, cwd, policy, settings;
        try {
          ({ lease: id, cwd, ...policy } = JSON.parse(data.toString()));
          if (typeof id !== 'string' || !/^[\w-]{11}$/.test(id) || id === basename(path)) throw new Error('Invalid lease ID');
          if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsolute(cwd))) throw new Error('Invalid launch folder');
          settings = validatePolicy(policy);
        } catch (error) { refuse(error); return; }
        const previous = byId.get(id);
        const lease = (async () => {
          if (previous) { previous.client.terminate(); await previous.lease; }
          if (client.readyState !== WebSocket.OPEN) return;
          const socket = join(dirname(path), id);
          // Codex saves a folder as trusted when a full-access thread starts there. Without a saved decision,
          // do not supply the folder. The launcher passes -C instead, so the TUI asks first.
          const projects = cwd && await readProjects(nativePath).catch(error => {
            console.error('Cannot check folder trust: ' + error.message);
          });
          const askTrust = Boolean(cwd) && !hasTrustDecision(projects, cwd);
          const stop = await listen(socket, nativePath, { ...serviceOptions, launch: { cwd: askTrust ? undefined : cwd, settings, sandbox: policy.sandbox, mcp: policy.mcp } }, false);
          try {
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ socket, askTrust }));
            await closed;
          } finally { await stop(); }
        })().catch(refuse);
        byId.set(id, { client, lease });
        leases.add(lease);
        lease.finally(() => {
          leases.delete(lease);
          if (byId.get(id)?.lease === lease) byId.delete(id);
        });
      });
      return;
    }
    client.pause();
    const upstream = new WebSocket('ws+unix://' + nativePath + ':/');
    client.on('error', () => client.terminate());
    upstream.on('error', () => client.terminate());
    client.once('close', () => upstream.terminate());
    const closedBeforeOpen = () => client.terminate();
    upstream.once('close', closedBeforeOpen);
    upstream.once('open', () => {
      upstream.off('close', closedBeforeOpen);
      if (client.readyState !== WebSocket.OPEN) return upstream.terminate();
      const stream = createWebSocketStream(upstream, { encoding: 'utf8', decodeStrings: false, readableObjectMode: true });
      stream.on('drain', () => client.resume());
      stream.on('error', () => client.terminate());
      routeCodex(client, serviceOptions, {
        lines: stream, exited: new Promise(resolve => upstream.once('close', resolve)),
        available: () => upstream.readyState === WebSocket.OPEN,
        write: line => stream.write(line), close: () => upstream.terminate(),
      });
      client.resume();
    });
  });
  await removeStaleSocket(path);
  server.listen(path);
  await once(server, 'listening');
  const close = async () => {
    sockets.close();
    const closed = new Promise(resolve => server.close(resolve));
    for (const client of sockets.clients) client.terminate();
    await Promise.all([...leases, closed]);
  };
  try { await chmod(path, 0o600); }
  catch (error) { await close(); throw error; }
  return close;
}
