import type { FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'node:crypto';
import { authService } from './auth.service.js';
import { sendSuccess, sendError } from '../../utils/response.js';
import { config } from '../../config/index.js';
import { loadUsablePermissions } from '../../middleware/permissions.js';
import { getTenantFeatureSnapshot } from '../../middleware/feature-gate.js';
import { clearLoginFailures, loginBlockedFor, recordLoginFailure } from './login-throttle.js';

export const authController = {
  async listShops(request: FastifyRequest, reply: FastifyReply) {
    if (!request.tenant) {
      return sendError(reply, 'No tenant context', 400);
    }
    const shops = await authService.listShops(request.tenant.id);
    return sendSuccess(reply, shops);
  },

  async login(
    request: FastifyRequest<{
      Body: { username: string; password: string };
    }>,
    reply: FastifyReply,
  ) {
    if (!request.tenant) {
      return sendError(reply, 'No tenant context', 400);
    }
    const tenantId = request.tenant.id;
    const { username, password } = request.body;

    const waitMs = loginBlockedFor(tenantId, username, request.ip);
    if (waitMs > 0) {
      const minutes = Math.ceil(waitMs / 60_000);
      reply.header('Retry-After', String(Math.ceil(waitMs / 1000)));
      return sendError(reply, `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, 429);
    }

    const user = await authService.validateCredentials(tenantId, username, password);
    if (!user) {
      recordLoginFailure(tenantId, username, request.ip);
      return sendError(reply, 'Invalid username or password', 401);
    }
    clearLoginFailures(tenantId, username, request.ip);

    const selectedShop =
      user.userShops.find((us) => us.isPrimary && us.shop.isActive)?.shop ??
      user.userShops.find((us) => us.shop.isActive)?.shop;
    if (!selectedShop) {
      return sendError(reply, 'No active shop is assigned to this user', 403);
    }

    const sessionId = crypto.randomUUID();
    const accessToken = request.server.jwt.sign(
      {
        sid: sessionId,
        userId: user.id,
        username: user.username,
        role: user.role,
        tenantId,
        shopId: selectedShop.id,
        isMobileOnly: user.isMobileOnly,
      },
      { expiresIn: config.jwt.accessExpiresIn },
    );

    const refreshToken = crypto.randomUUID();
    const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

    await authService.storeRefreshToken(user.id, tenantId, refreshHash, sessionId, request.headers['user-agent']);
    await authService.updateLastLogin(user.id);

    return sendSuccess(reply, {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        role: user.role,
        roleId: (user as any).roleId ?? null,
        isMobileOnly: user.isMobileOnly,
        preferences: (user as any).preferences ?? null,
      },
      tenant: {
        id: request.tenant.id,
        slug: request.tenant.slug,
        name: request.tenant.name,
      },
      features: await getTenantFeatureSnapshot(request.tenant.id),
      permissions: Array.from(await loadUsablePermissions(user.id, request.tenant?.id)),
      shop: { id: selectedShop.id, name: selectedShop.name, code: selectedShop.code },
    });
  },

  async refresh(
    request: FastifyRequest<{ Body: { refreshToken: string } }>,
    reply: FastifyReply,
  ) {
    if (!request.tenant) {
      return sendError(reply, 'No tenant context', 400);
    }
    const tenantId = request.tenant.id;
    const { refreshToken } = request.body;
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

    const stored = await authService.findValidRefreshToken(tokenHash, tenantId);
    if (!stored) {
      return sendError(reply, 'Invalid or expired refresh token', 401);
    }

    const selectedShop =
      stored.user.userShops.find((us) => us.isPrimary && us.shop.isActive)?.shop ??
      stored.user.userShops.find((us) => us.shop.isActive)?.shop;
    if (!selectedShop) {
      return sendError(reply, 'No active shop is assigned to this user', 403);
    }

    const sessionId = stored.sessionId ?? crypto.randomUUID();
    const newRefreshToken = crypto.randomUUID();
    const rotated = await authService.rotateRefreshToken(tokenHash, {
      userId: stored.userId,
      tenantId,
      tokenHash: crypto.createHash('sha256').update(newRefreshToken).digest('hex'),
      sessionId,
      deviceInfo: stored.deviceInfo,
    });
    if (!rotated) {
      return sendError(reply, 'Invalid or expired refresh token', 401);
    }

    const accessToken = request.server.jwt.sign(
      {
        sid: sessionId,
        userId: stored.user.id,
        username: stored.user.username,
        role: stored.user.role,
        tenantId,
        shopId: selectedShop.id,
        isMobileOnly: stored.user.isMobileOnly,
      },
      { expiresIn: config.jwt.accessExpiresIn },
    );

    return sendSuccess(reply, { accessToken, refreshToken: newRefreshToken });
  },

  async me(request: FastifyRequest, reply: FastifyReply) {
    if (!request.currentUser) {
      return sendError(reply, 'Authentication required', 401);
    }
    if (!request.tenant) {
      return sendError(reply, 'No tenant context', 400);
    }

    // Fetch full user with shops from DB (not just JWT payload)
    const user = await authService.getUserWithShops(request.currentUser.userId, request.tenant.id);
    if (!user) {
      return sendError(reply, 'User not found', 404);
    }

    return sendSuccess(reply, {
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        role: user.role,
        roleId: (user as any).roleId ?? null,
        isMobileOnly: user.isMobileOnly,
        preferences: (user as any).preferences ?? null,
      },
      tenant: {
        id: request.tenant.id,
        slug: request.tenant.slug,
        name: request.tenant.name,
      },
      features: await getTenantFeatureSnapshot(request.tenant.id),
      permissions: Array.from(await loadUsablePermissions(user.id, request.tenant?.id)),
      shops: user.userShops.map((us: any) => ({
        id: us.shop.id,
        name: us.shop.name,
        code: us.shop.code,
      })),
    });
  },

  async getPreferences(request: FastifyRequest, reply: FastifyReply) {
    if (!request.currentUser) {
      return sendError(reply, 'Authentication required', 401);
    }
    const prefs = await authService.getPreferences(request.currentUser.userId);
    return sendSuccess(reply, prefs ?? {});
  },

  async updatePreferences(
    request: FastifyRequest<{ Body: Record<string, unknown> }>,
    reply: FastifyReply,
  ) {
    if (!request.currentUser) {
      return sendError(reply, 'Authentication required', 401);
    }
    // Merge with existing so partial updates don't wipe other prefs
    const existing = (await authService.getPreferences(request.currentUser.userId)) ?? {};
    const next = { ...existing, ...(request.body ?? {}) };
    const saved = await authService.updatePreferences(request.currentUser.userId, next);
    return sendSuccess(reply, saved ?? {});
  },

  async logout(request: FastifyRequest<{ Body?: { refreshToken?: string } | null }>, reply: FastifyReply) {
    const refreshToken = request.body?.refreshToken;
    await authService.endSession(request.currentUser!.userId, {
      sessionId: request.currentUser!.sessionId,
      tokenHash: refreshToken ? crypto.createHash('sha256').update(refreshToken).digest('hex') : undefined,
    });
    return sendSuccess(reply, { message: 'Logged out successfully' });
  },

  async changePassword(
    request: FastifyRequest<{ Body: { currentPassword: string; newPassword: string } }>,
    reply: FastifyReply,
  ) {
    if (!request.currentUser) {
      return sendError(reply, 'Authentication required', 401);
    }

    const { currentPassword, newPassword } = request.body;

    try {
      await authService.changePassword(request.currentUser.userId, currentPassword, newPassword);
      return sendSuccess(reply, { message: 'Password changed successfully' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to change password';
      if (message === 'Current password is incorrect') {
        return sendError(reply, message, 400);
      }
      if (message === 'User not found') {
        return sendError(reply, message, 404);
      }
      return sendError(reply, message, 500);
    }
  },

  async switchShop(
    request: FastifyRequest<{ Body: { shopId: string } }>,
    reply: FastifyReply,
  ) {
    if (!request.currentUser) {
      return sendError(reply, 'Authentication required', 401);
    }
    if (!request.tenant) {
      return sendError(reply, 'No tenant context', 400);
    }

    const usable = await loadUsablePermissions(request.currentUser.userId, request.tenant.id);
    if (!usable.has('shop.switch')) {
      return sendError(reply, 'You cannot switch shops', 403);
    }

    const tenantId = request.tenant.id;
    const hasAccess = await authService.verifyUserShopAccess(
      request.currentUser.userId,
      request.body.shopId,
      tenantId,
    );
    if (!hasAccess) {
      return sendError(reply, 'You do not have access to this shop', 403);
    }

    const newShopId = request.body.shopId;

    const { userId, username, role, isMobileOnly, sessionId } = request.currentUser;
    const accessToken = request.server.jwt.sign(
      { ...(sessionId ? { sid: sessionId } : {}), userId, username, role, tenantId, shopId: newShopId, isMobileOnly },
      { expiresIn: config.jwt.accessExpiresIn },
    );

    // Fetch shop details to return to frontend
    const shop = await authService.getShopById(newShopId, tenantId);

    return sendSuccess(reply, {
      accessToken,
      shop: shop ? { id: shop.id, name: shop.name, code: shop.code } : null,
    });
  },
};
