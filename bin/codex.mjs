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
    if (!launch.stock && Object.keys(launch.policy).length) {
      lease = new WebSocket('ws+unix://' + socket + ':/launch', { handshakeTimeout: 5000 });
      await once(lease, 'open');
      const reply = Promise.race([once(lease, 'message'), once(lease, 'close').then(() => { throw new Error('Launch connection closed'); })]);
      lease.send(JSON.stringify(launch.policy));
      const [data] = await reply;
      socket = JSON.parse(data).socket;
    }
    child = spawn(stock, launch.stock ? args : ['--remote', 'unix://' + socket, ...launch.client], { stdio: 'inherit' });
    const terminate = () => child.kill('SIGTERM');
    process.once('SIGTERM', terminate);
    try {
      const [code, signal] = await once(child, 'exit');
      return code ?? (signal === 'SIGINT' ? 130 : 143);
    } finally { process.off('SIGTERM', terminate); }
  } finally { lease?.close(); }
}
try { process.exitCode = await main(); }
catch (error) { console.error('codex: ' + error.message); process.exitCode = 1; }
