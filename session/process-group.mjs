import { setTimeout as delay } from 'node:timers/promises';

// Detached app-servers can start helpers in the same group. Recovery waits for the whole group.
export async function stopProcessGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  function signal(value) {
    try { process.kill(-pid, value); return true; }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  for (const action of ['SIGTERM', 'SIGKILL']) {
    if (!signal(action)) return;
    const deadline = Date.now() + 2000;
    do {
      if (!signal(0)) return;
      await delay(25);
    } while (Date.now() < deadline);
  }
  if (signal(0)) throw new Error('Could not confirm app-server process group exit: ' + pid);
}
