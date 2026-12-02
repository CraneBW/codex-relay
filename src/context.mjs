import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { socketDir } from './paths.mjs';
import { validReplyRoute } from './reply-route.mjs';

export const contextKey = join(socketDir, 'context.key');
let cachedKey;

function signPayload(payload) {
  const { dev, ino, mtimeNs, ctimeNs } = statSync(contextKey, { bigint: true });
  if (cachedKey?.dev !== dev || cachedKey.ino !== ino || cachedKey.mtimeNs !== mtimeNs || cachedKey.ctimeNs !== ctimeNs)
    cachedKey = { dev, ino, mtimeNs, ctimeNs, bytes: readFileSync(contextKey) };
  return createHmac('sha256', cachedKey.bytes).update(JSON.stringify(payload)).digest('hex');
}

export const sign = (origin, roots, replyRoute) => signPayload(replyRoute === undefined
  ? [origin, roots] : [origin, roots, 'reply-route', replyRoute]);
export const signAdoption = (origin, roots, id) => signPayload([origin, roots, 'adopt', id]);
export const normalizeSourceTitle = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
export const signConversationAdoption = (origin, roots, sourceTitle) =>
  signPayload([origin, roots, 'adopt-conversation', normalizeSourceTitle(sourceTitle) || null]);

function checkProof(proof, expected) {
  return typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof) &&
    timingSafeEqual(Buffer.from(expected(), 'hex'), Buffer.from(proof, 'hex'));
}

export const checkContext = args => (args.replyRoute === undefined || validReplyRoute(args.replyRoute)) &&
  checkProof(args.hostProof, () => sign(args.origin, args.roots, args.replyRoute));
export const checkAdoption = args => checkProof(args.adoptionProof, () => signAdoption(args.origin, args.roots, args.id));
export const checkConversationAdoption = args => checkProof(args.adoptionProof,
  () => signConversationAdoption(args.origin, args.roots, args.sourceTitle));
