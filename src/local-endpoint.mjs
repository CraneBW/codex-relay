import { createHash } from 'node:crypto';
import { join } from 'node:path';

export function localEndpoint(kind, directory) {
  const suffix = createHash('sha256').update(directory).digest('hex').slice(0, kind === 'desktop' ? 16 : 12);
  return join('/tmp', 'codex-relay-' + kind + '-' + process.getuid() + '-' + suffix);
}
