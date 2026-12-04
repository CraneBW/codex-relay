import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import net from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { lockDirectory, prepareSocketDirectory } from '../src/ipc.mjs';

export async function runDesktopCli(codex, args, path) {
  if (!codex) throw Error('缺少桌面版 Codex CLI 路径。');
  const index = args.indexOf('app-server');
  const plainAppServer = index >= 0 &&
    !args.slice(index + 1).some(arg => ['proxy','daemon','generate-ts','generate-json-schema','help','--help','-h','--print-startup-config','--startup-sign-out'].includes(arg) ||
      arg === '--stdio' || /^--listen(?:=|$)/.test(arg));
  if (!plainAppServer) {
    const child = spawn(codex,args,{ stdio:'inherit' });
    process.exitCode = await childExit(child);
    return;
  }
  const directory = dirname(path);
  prepareSocketDirectory(directory);
  const lock = lockDirectory(directory, 'desktop-bridge.lock.sqlite');
  if (!lock) throw Error('已有桌面进程使用此 Codex Relay 套接字。');
  let child, exited, ws, lines;
  const stop = () => {
    lines?.close();
    process.stdin.pause();
    ws?.terminate();
    child?.kill('SIGTERM');
  };
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try {
    if (await listening(path)) throw Error('套接字已有监听者，请关闭原 Codex 桌面应用后再启动。');
    const { default:{ desktopWebSocket } } = await import(new URL('../dist/desktop-notice.cjs',import.meta.url).href);
    child = spawn(codex,[...args,'--listen','unix://' + path],{ stdio:['ignore','ignore','inherit'], env:{ ...process.env, CODEX_RELAY_COMMUNITY_SESSION:path } });
    exited = childExit(child);
    const ended = exited.then(() => { throw Error('Codex App Server 在共享套接字就绪前退出。'); });
    void ended.catch(() => {});
    for (let tries=0; !await listening(path); tries++) {
      if (tries >= 160) throw Error('Codex App Server 共享套接字启动超时。');
      await Promise.race([delay(50),ended]);
    }
    ws = desktopWebSocket(path);
    await new Promise((resolve,reject) => {
      ws.once('open',resolve);
      ws.once('error',reject);
      ws.once('close',() => reject(Error('桌面 App Server 连接已关闭。')));
    });
    ws.on('error',stop);
    ws.on('close',stop);
    ws.on('message',data => {
      if (!process.stdout.write(data.toString() + '\n')) ws.pause();
    });
    const drain = () => ws.resume();
    process.stdout.on('drain',drain);
    try {
      lines = createInterface({ input:process.stdin, crlfDelay:Infinity });
      for await (const line of lines) {
        if (line) await new Promise((resolve,reject) => ws.send(line,error => error ? reject(error) : resolve()));
      }
    } finally { process.stdout.off('drain',drain); }
  } finally {
    stop();
    if (exited) process.exitCode = await exited;
    lock.close();
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
}

function childExit(child) {
  return new Promise((resolve,reject) => {
    child.once('error',reject);
    child.once('exit',(code,signal) => resolve(code ?? (signal === 'SIGTERM' ? 0 : 1)));
  });
}

async function listening(path) {
  try {
    const stat = lstatSync(path);
    if (stat.uid !== process.getuid() || !stat.isSymbolicLink() && !stat.isSocket())
      throw Error('共享套接字路径已被其他文件占用。');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return new Promise((resolve,reject) => {
    const socket = net.createConnection({ path });
    socket.once('connect',() => { socket.destroy(); resolve(true); });
    socket.once('error',error => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}
