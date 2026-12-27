/**
 * Platform admin authentication middleware. Validates the bearer token
 * against the SEPARATE `PlatformUser` identity store (NOT the per-tenant
 * `User` table). Used exclusively by `/api/v1/platform/*` routes.
 *
 * Platform admin JWTs carry a `scope: 'platform'` claim that the tenant
 * `authenticate` middleware does NOT recognise, so the two token kinds
 * cannot be confused.
 */
import type { FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../config/database.js';

export async function platformAuthenticate(request: FastifyRequest, reply: FastifyReply) {
  const token = request.headers.authorization?.replace('Bearer ', '');
  if (!token) {
    return reply.status(401).send({ success: false, error: 'Authentication required' });
  }

  let decoded: { platformUserId?: string; username: string; scope?: string; sid?: string };
  try {
    decoded = await request.server.jwt.verify(token);
  } catch {
    return reply.status(401).send({ success: false, error: 'Invalid or expired token' });
  }

  // Reject tenant tokens (no scope claim, or scope !== 'platform').
  if (decoded.scope !== 'platform' || !decoded.platformUserId) {
    return reply.status(403).send({
      success: false,
      error: 'Platform admin token required',
    });
  }

  // As for tenant users: switched off or signed out takes effect at once.
  const admin = await prisma.platformUser.findUnique({
    where: { id: decoded.platformUserId },
    select: {
      isActive: true,
      refreshTokens: { where: { sessionId: decoded.sid ?? '', revokedAt: null }, select: { id: true }, take: 1 },
    },
  });
  if (!admin?.isActive) {
    return reply.status(401).send({ success: false, error: 'This account is switched off' });
  }
  if (decoded.sid && admin.refreshTokens.length === 0) {
    return reply.status(401).send({ success: false, error: 'This session has ended. Sign in again.' });
  }

  request.platformUser = {
    platformUserId: decoded.platformUserId,
    username: decoded.username,
  };
}
