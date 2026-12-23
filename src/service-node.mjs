import { existsSync, realpathSync } from 'node:fs';

// Keep the user's selected installation. Prefer a stable Homebrew symlink
// when it refers to exactly the Node binary launching the installer.
export const serviceNode = (process.platform === 'darwin' &&
  ['/opt/homebrew/bin/node','/usr/local/bin/node'].find(path =>
    existsSync(path) && realpathSync(path) === process.execPath)) || process.execPath;
