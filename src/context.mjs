import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { socketDir } from './paths.mjs';
import { isDesktopReplyRoute, validReplyRoute } from './reply-route.mjs';
import { signContext, signPayload } from './context-proof.mjs';

export const contextKey = join(socketDir, 'context.key');
export const sign = (origin, roots, replyRoute) => signContext(contextKey, origin, roots, replyRoute);
export const signAdoption = (origin, roots, id) => signPayload(contextKey, [origin, roots, 'adopt', id]);
export const normalizeSourceTitle = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
export const signConversationAdoption = (origin, roots, sourceTitle) =>
  signPayload(contextKey, [origin, roots, 'adopt-conversation', normalizeSourceTitle(sourceTitle) || null]);

function checkProof(proof, expected) {
  return typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof) &&
    timingSafeEqual(Buffer.from(expected(), 'hex'), Buffer.from(proof, 'hex'));
}

export const checkContext = args => (args.replyRoute === undefined || validReplyRoute(args.replyRoute)) &&
  checkProof(args.hostProof, () => isDesktopReplyRoute(args.replyRoute)
    ? signPayload(contextKey, [args.origin, args.roots, 'desktop-reply', args.replyRoute, args.desktopReadOnly === true])
    : sign(args.origin, args.roots, args.replyRoute));
export const checkAdoption = args => checkProof(args.adoptionProof, () => signAdoption(args.origin, args.roots, args.id));
export const checkRouteReady = args => validReplyRoute(args.replyRoute) &&
  checkProof(args.hostProof, () => signPayload(contextKey, ['route-ready', args.replyRoute]));
export const checkUpgrade = (args,buildId) => !!buildId && args.buildId === buildId &&
  checkProof(args.hostProof, () => signPayload(contextKey, ['prepare-upgrade', buildId]));
export const checkConversationAdoption = args => checkProof(args.adoptionProof,
  () => signConversationAdoption(args.origin, args.roots, args.sourceTitle));
