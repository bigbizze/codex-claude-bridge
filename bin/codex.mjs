#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stockCodex } from '../session/stock.mjs';
import WebSocket from 'ws';
import { launchPolicy } from '../session/launch-policy.mjs';

async function main() {
  const args = process.argv.slice(2), stock = stockCodex();
  const launch = launchPolicy(args);
  let socket = process.env.CODEX_BRIDGE_SOCKET || join(process.env.XDG_RUNTIME_DIR || join(tmpdir(), 'codex-' + process.getuid()), 'codex-bridge', 'app.sock');
  let lease, child;
  try {
    if (!launch.stock) {
      lease = new WebSocket('ws+unix://' + socket + ':/launch', { handshakeTimeout: 5000 });
      await once(lease, 'open');
      const handshake = new AbortController();
      const options = { signal: AbortSignal.any([handshake.signal, AbortSignal.timeout(5000)]) };
      const reply = Promise.race([once(lease, 'message', options), once(lease, 'close', options).then(([code, reason]) => {
        throw new Error(reason.toString() || 'Launch connection closed (' + code + ')');
      })]);
      lease.send(JSON.stringify(launch.policy));
      const [data] = await reply.catch(error => {
        if (options.signal.aborted) throw new Error('Timed out waiting for the bridge launch socket');
        throw error;
      }).finally(() => handshake.abort());
      socket = JSON.parse(data).socket;
      // A lease can fail after the handshake timer and its temporary listeners expire.
      lease.on('error', error => console.error('codex: launch connection failed: ' + error.message));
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
  } finally { lease?.close(); }
}
try { process.exitCode = await main(); }
catch (error) { console.error('codex: ' + error.message); process.exitCode = 1; }
