import { setTimeout as delay } from 'node:timers/promises';

// Detached app-servers can start helpers in the same group. Recovery waits for the whole group.
export async function stopProcessGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  function signal(value) {
    try { process.kill(-pid, value); return true; }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  if (!signal('SIGTERM')) return;
  const deadline = Date.now() + 2000;
  while (signal(0) && Date.now() < deadline) await delay(25);
  if (Date.now() >= deadline) signal('SIGKILL');
}
