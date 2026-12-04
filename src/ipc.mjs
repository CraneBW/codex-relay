import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function prepareSocketDirectory(path) {
  mkdirSync(path, { recursive:true, mode:0o700 });
  const directory = lstatSync(path);
  if (!directory.isDirectory() || directory.uid !== process.getuid()) throw Error('套接字目录的所有者不匹配。');
  chmodSync(path, 0o700);
}

export function lockDirectory(dir, file) {
  const lock = new DatabaseSync(join(dir, file));
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if ([5, 6].includes(error.errcode & 0xff)) return null;
    throw error;
  }
}
