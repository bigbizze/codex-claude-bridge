#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stockCodex } from '../session/stock.mjs';
import WebSocket from 'ws';
import { launchPolicy } from '../session/launch-policy.mjs';
import { platform } from '../session/platform.mjs';

// Ask the shared service for a launch socket. The service keeps the lease while this connection is open.
async function requestLease(socket, request, signal) {
  const lease = new WebSocket('ws+unix://' + socket + ':/launch', { handshakeTimeout: 5000 });
  try {
    await once(lease, 'open', { signal });
    const handshake = new AbortController();
    const timeout = AbortSignal.timeout(5000);
    const options = { signal: AbortSignal.any([handshake.signal, timeout, signal]) };
    const reply = Promise.race([once(lease, 'message', options), once(lease, 'close', options).then(([code, reason]) => {
      throw new Error(reason.toString() || 'Launch connection closed (' + code + ')');
    })]);
    lease.send(JSON.stringify(request));
    const [data] = await reply.catch(error => {
      if (timeout.aborted) throw new Error('Timed out waiting for the bridge launch socket');
      throw error;
    }).finally(() => handshake.abort());
    const { socket: granted, askTrust } = JSON.parse(data);
    if (typeof granted !== 'string' || !granted) throw new Error('The bridge did not return a launch socket');
    return { lease, socket: granted, askTrust };
  } catch (error) { lease.on('error', () => {}); lease.terminate(); throw error; }
}

async function main() {
  const args = process.argv.slice(2), stock = stockCodex();
  const launch = launchPolicy(args);
  const service = process.env.CODEX_BRIDGE_SOCKET || join(platform.runtimeDir(), 'codex-bridge', 'app.sock');
  // The service names the lease socket after this ID. A renewed lease gets the same path,
  // so the TUI reconnects by itself after a service restart.
  // The service starts new threads in cwd. With -C, the TUI refuses /resume for sessions from other folders,
  // so add it only when Codex must ask whether to trust the folder.
  const request = { lease: randomBytes(8).toString('base64url'), cwd: launch.cwd ?? process.cwd(), ...launch.policy };
  const exited = new AbortController();
  let lease, child, socket;
  // Renew the lease until the service accepts it again or Codex exits.
  async function renew() {
    while (!exited.signal.aborted) {
      try {
        await delay(1000, undefined, { signal: exited.signal });
        const granted = await requestLease(service, request, exited.signal);
        // The running TUI reconnects only to the socket path it was started with.
        if (granted.socket !== socket) { granted.lease.terminate(); continue; }
        keep(granted.lease);
        return;
      } catch {}
    }
  }
  function keep(current) {
    current.on('error', () => {});
    if (exited.signal.aborted) { current.terminate(); return; }
    lease = current;
    lease.once('close', () => { if (!exited.signal.aborted) void renew(); });
  }
  try {
    if (!launch.stock) {
      const granted = await requestLease(service, request, exited.signal);
      socket = granted.socket;
      if (granted.askTrust && launch.canAskTrust) launch.client.unshift('-C', process.cwd());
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
  } finally { exited.abort(); lease?.close(); }
}
try { process.exitCode = await main(); }
catch (error) { console.error('codex: ' + error.message); process.exitCode = 1; }
