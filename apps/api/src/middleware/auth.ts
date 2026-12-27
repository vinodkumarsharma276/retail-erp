import type { FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../config/database.js';

interface TenantTokenClaims {
  userId?: string;
  username: string;
  role: string;
  /**
   * Owning tenant of the user — must match the resolved request tenant
   * to prevent a stolen token from one subdomain being replayed on
   * another. Defense in depth on top of `User(tenantId, username)`
   * uniqueness.
   */
  tenantId?: string;
  shopId?: string;
  isMobileOnly: boolean;
  /** The sign-in it was issued for. Absent on tokens issued before sessions were tracked. */
  sid?: string;
  /** Only platform-admin tokens carry a scope; they are never valid here. */
  scope?: string;
}

/**
 * Tenant user authentication. Accepts only tenant access tokens for the
 * resolved tenant, and only while the user is still active — the user row is
 * read on every request, so switching someone off takes effect at once
 * rather than when their access token expires. The token's own sign-in must
 * still be open too: signing out, or a password change or reset, closes it by
 * revoking its refresh token.
 */
export async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  const token = request.headers.authorization?.replace('Bearer ', '');
  if (!token) {
    return reply.status(401).send({ success: false, error: 'Authentication required' });
  }

  let decoded: TenantTokenClaims;
  try {
    decoded = await request.server.jwt.verify<TenantTokenClaims>(token);
  } catch {
    return reply.status(401).send({ success: false, error: 'Invalid or expired token' });
  }

  if (decoded.scope !== undefined) {
    return reply.status(403).send({ success: false, error: 'Tenant user token required' });
  }
  if (!decoded.userId || !decoded.tenantId || !decoded.shopId) {
    return reply.status(401).send({ success: false, error: 'Invalid or expired token' });
  }
  if (!request.tenant || decoded.tenantId !== request.tenant.id) {
    return reply.status(403).send({
      success: false,
      error: 'Token does not belong to this tenant',
    });
  }

  const user = await prisma.user.findFirst({
    where: { id: decoded.userId, tenantId: decoded.tenantId },
    select: {
      isActive: true,
      role: true,
      isMobileOnly: true,
      refreshTokens: { where: { sessionId: decoded.sid ?? '', revokedAt: null }, select: { id: true }, take: 1 },
    },
  });
  if (!user?.isActive) {
    return reply.status(401).send({ success: false, error: 'This account is switched off' });
  }
  if (decoded.sid && user.refreshTokens.length === 0) {
    return reply.status(401).send({ success: false, error: 'This session has ended. Sign in again.' });
  }

  request.currentUser = {
    userId: decoded.userId,
    username: decoded.username,
    role: user.role as any,
    tenantId: decoded.tenantId,
    shopId: decoded.shopId,
    isMobileOnly: user.isMobileOnly,
    sessionId: decoded.sid,
  };
}
