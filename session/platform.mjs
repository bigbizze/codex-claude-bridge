import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// The only place that reads process.platform. Other modules use these values
// and do not check the OS. Add a value here only when Linux and macOS differ.
const platforms = {
  linux: {
    // Longest Unix socket path: sun_path is 108 bytes, including the final null byte.
    socketPathMax: 107,
    // systemd and most desktop sessions set XDG_RUNTIME_DIR to a private per-user folder.
    runtimeDir: () => process.env.XDG_RUNTIME_DIR || join(tmpdir(), 'codex-' + process.getuid()),
  },
  darwin: {
    socketPathMax: 103,
    // macOS has no XDG_RUNTIME_DIR. The OS clears $TMPDIR at boot and removes files in it that
    // are older than 3 days, which can include the service lock. ~/Library/Caches is per user and kept.
    runtimeDir: () => process.env.XDG_RUNTIME_DIR || join(homedir(), 'Library', 'Caches'),
  },
};

export const platform = platforms[process.platform];
if (!platform) throw new Error('The bridge supports Linux and macOS, not ' + process.platform);
