import { lstatSync, unlinkSync } from 'node:fs';

export function unlinkIfPresent(path) {
  // Treat directory symlinks as links. Nonrecursive rmSync can follow them when checking their type.
  if (!lstatSync(path, { throwIfNoEntry:false })) return;
  try { unlinkSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
