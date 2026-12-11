import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout = '.', host, countArg = '8', compression = 'no'] = process.argv.slice(2);
const root = resolve(checkout), count = Number(countArg);
assert(host && Number.isSafeInteger(count) && count > 0 && ['no','yes'].includes(compression));
const { executionHost, targetCommand, targetPrefix } = await import(pathToFileURL(join(root, 'src/execution.mjs')));
assert.equal(executionHost(host), host);
const openSsh = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
  '-o', 'ControlPath=none', '-o', 'Compression=' + compression];
const options = { encoding:'utf8', timeout:15000, env:{ ...process.env, LC_ALL:'C' } };
const remote = command => execFileSync('ssh', [...openSsh, '--', host, command], options).trim();
const dir = mkdtempSync(join(tmpdir(), 'relay-ssh-stats-'));
let target;
function measure(action, index, targetId = '') {
  const { args } = targetCommand(host, target, 'benchmark-' + index, 1, action, targetId, 'benchmark-attempt');
  const command = args.at(-1);
  const log = join(dir, action + '-' + index + '.log');
  const start = performance.now();
  const stdout = execFileSync('ssh', ['-v', '-E', log, ...openSsh, '--', host,
    'CODEX_RELAY_TARGET_DATA=' + target + '/leases ' + command], options);
  const elapsedMs = performance.now() - start;
  const line = stdout.split('\n').find(value => value.startsWith(targetPrefix));
  assert(line, 'target runner did not return a lease receipt');
  const receipt = JSON.parse(line.slice(targetPrefix.length));
  assert.equal(receipt.status, action === 'reserve' ? 'held' : 'stopped');
  if (targetId) assert.equal(receipt.targetId, targetId);
  const stats = readFileSync(log, 'utf8').match(/Transferred: sent (\d+), received (\d+) bytes/);
  assert(stats, 'OpenSSH did not report transferred bytes');
  return { targetId:receipt.targetId, commandBytes:Buffer.byteLength(command), sent:+stats[1], received:+stats[2], elapsedMs };
}

function summarize(rows) {
  const median = key => rows.map(row => row[key]).sort((a,b) => a-b)[Math.ceil(rows.length / 2) - 1];
  return { count:rows.length, commandBytes:median('commandBytes'), sentBytes:median('sent'),
    receivedBytes:median('received'), p50Ms:+median('elapsedMs').toFixed(3) };
}

try {
  target = remote('mktemp -d /tmp/relay-wire.XXXXXXXX');
  assert.match(target, /^\/tmp\/relay-wire\.[a-zA-Z0-9]+$/);
  const reservations = [], releases = [];
  for (let i = 0; i < count; i++) {
    const reservation = measure('reserve', i);
    reservations.push(reservation);
    releases.push(measure('release', i, reservation.targetId));
  }
  console.log(JSON.stringify({
    revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
    platform:process.platform, target:host, compression,
    reserve:summarize(reservations), release:summarize(releases),
  }, null, 2));
} finally {
  try {
    if (target && /^\/tmp\/relay-wire\.[a-zA-Z0-9]+$/.test(target)) remote(
      'rm -f ' + target + '/leases/leases-v1.sqlite* && rmdir ' + target + '/leases ' + target);
  } finally { rmSync(dir, { recursive:true, force:true }); }
}
