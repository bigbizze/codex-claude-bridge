#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stockCodex } from '../session/stock.mjs';
import WebSocket from 'ws';
import { launchPolicy } from '../session/launch-policy.mjs';

// Ask the shared service for a launch socket. The service keeps the lease while this connection is open.
async function requestLease(socket, request) {
  const lease = new WebSocket('ws+unix://' + socket + ':/launch', { handshakeTimeout: 5000 });
  try {
    await once(lease, 'open');
    const handshake = new AbortController();
    const options = { signal: AbortSignal.any([handshake.signal, AbortSignal.timeout(5000)]) };
    const reply = Promise.race([once(lease, 'message', options), once(lease, 'close', options).then(([code, reason]) => {
      throw new Error(reason.toString() || 'Launch connection closed (' + code + ')');
    })]);
    lease.send(JSON.stringify(request));
    const [data] = await reply.catch(error => {
      if (options.signal.aborted) throw new Error('Timed out waiting for the bridge launch socket');
      throw error;
    }).finally(() => handshake.abort());
    return { lease, socket: JSON.parse(data).socket };
  } catch (error) { lease.terminate(); throw error; }
}

async function main() {
  const args = process.argv.slice(2), stock = stockCodex();
  const launch = launchPolicy(args);
  const service = process.env.CODEX_BRIDGE_SOCKET || join(process.env.XDG_RUNTIME_DIR || join(tmpdir(), 'codex-' + process.getuid()), 'codex-bridge', 'app.sock');
  // The service names the lease socket after this ID. A renewed lease gets the same path,
  // so the TUI reconnects by itself after a service restart.
  const request = { lease: randomBytes(8).toString('base64url'), ...launch.policy };
  let lease, child, exited = false;
  // Renew the lease until the service accepts it again or Codex exits.
  async function renew() {
    while (!exited) {
      await delay(1000);
      try {
        const renewed = await requestLease(service, request);
        if (exited) { renewed.lease.close(); return; }
        keep(renewed.lease);
        return;
      } catch {}
    }
  }
  function keep(current) {
    lease = current;
    lease.on('error', () => {});
    lease.once('close', () => { if (!exited) void renew(); });
  }
  try {
    let socket;
    if (!launch.stock) {
      const granted = await requestLease(service, request);
      socket = granted.socket;
      keep(granted.lease);
    }
    child = spawn(stock, launch.stock ? args : ['--remote', 'unix://' + socket, ...launch.client], { stdio: 'inherit' });
    const terminate = () => child.kill('SIGTERM');
    // The terminal delivers SIGINT to the foreground child as well.
    const keepLease = () => {};
    process.on('SIGINT', keepLease);
    process.once('SIGTERM', terminate);
    try {
      const [code, signal] = await once(child, 'exit');
      return code ?? (signal === 'SIGINT' ? 130 : 143);
    } finally { process.off('SIGINT', keepLease); process.off('SIGTERM', terminate); }
  } finally { exited = true; lease?.close(); }
}
try { process.exitCode = await main(); }
catch (error) { console.error('codex: ' + error.message); process.exitCode = 1; }
