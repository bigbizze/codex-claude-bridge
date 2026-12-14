import { setTimeout as delay } from 'node:timers/promises';

// Detached app-servers can start helpers in the same group. Recovery waits for the whole group.
export async function stopProcessGroup(pid, { kill = process.kill, wait = delay, timeoutMs = 2000, intervalMs = 25 } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  let lastEperm;
  function signal(value) {
    try { kill(-pid, value); lastEperm = undefined; return 'alive'; }
    catch (error) {
      if (error.code === 'ESRCH') return 'gone';
      // On macOS, kill(-pgid, ...) returns EPERM while exited members are zombies awaiting reap.
      if (error.code === 'EPERM') { lastEperm = error; return 'eperm'; }
      throw error;
    }
  }
  for (const action of ['SIGTERM', 'SIGKILL']) {
    if (signal(action) === 'gone') return;
    const deadline = Date.now() + timeoutMs;
    do {
      if (signal(0) === 'gone') return;
      await wait(intervalMs);
    } while (Date.now() < deadline);
  }
  const status = signal(0);
  if (status === 'gone') return;
  if (status === 'eperm') throw lastEperm;
  throw new Error('Could not confirm app-server process group exit: ' + pid);
}
