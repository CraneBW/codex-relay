import { createHmac } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

let cachedKey;

export function signPayload(path, payload) {
  const { dev, ino, mtimeNs, ctimeNs } = statSync(path, { bigint:true });
  if (cachedKey?.path !== path || cachedKey.dev !== dev || cachedKey.ino !== ino ||
      cachedKey.mtimeNs !== mtimeNs || cachedKey.ctimeNs !== ctimeNs)
    cachedKey = { path, dev, ino, mtimeNs, ctimeNs, bytes:readFileSync(path) };
  return createHmac('sha256', cachedKey.bytes).update(JSON.stringify(payload)).digest('hex');
}

export const signContext = (path, origin, roots, replyRoute) => signPayload(path, replyRoute === undefined
  ? [origin, roots] : [origin, roots, 'reply-route', replyRoute]);
