import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { invalidateTenantCache } from '../../middleware/tenant-resolver.js';
import { invalidateFeatureCache } from '../../middleware/feature-gate.js';
import { invalidatePermissionCache } from '../../middleware/permissions.js';
import { ensureDefaultRoles } from '../roles/default-roles.js';
import { ALL_FEATURE_KEYS, FeatureKey, OWNER_ROLE_CODE } from '@retailerp/shared-types';

const SALT_ROUNDS = 10;
/** Same window as tenant user refresh tokens. */
const REFRESH_TOKEN_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Platform admin authentication ──────────────────────────────────────────

export const platformAuthService = {
  async validateCredentials(username: string, password: string) {
    const admin = await prisma.platformUser.findUnique({ where: { username } });
    if (!admin || !admin.isActive) return null;
    const ok = await bcrypt.compare(password, admin.passwordHash);
    return ok ? admin : null;
  },

  async storeRefreshToken(platformUserId: string, tokenHash: string, sessionId: string, deviceInfo?: string | null) {
    await prisma.platformRefreshToken.create({
      data: {
        platformUserId,
        tokenHash,
        sessionId,
        deviceInfo: deviceInfo ?? null,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_MS),
      },
    });
  },

  /** As `authService.rotateRefreshToken`. */
  async rotateRefreshToken(
    oldTokenHash: string,
    next: { platformUserId: string; tokenHash: string; sessionId: string; deviceInfo: string | null },
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.platformRefreshToken.updateMany({
        where: { tokenHash: oldTokenHash, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (count === 0) return false;
      await tx.platformRefreshToken.create({ data: { ...next, expiresAt: new Date(Date.now() + REFRESH_TOKEN_MS) } });
      return true;
    });
  },

  /** Ends the sign-in a refresh token belongs to, even if it has been rotated since. */
  async endSession(tokenHash: string) {
    const token = await prisma.platformRefreshToken.findFirst({ where: { tokenHash } });
    if (!token) return;
    await prisma.platformRefreshToken.updateMany({
      where: {
        platformUserId: token.platformUserId,
        revokedAt: null,
        ...(token.sessionId ? { sessionId: token.sessionId } : { tokenHash }),
      },
      data: { revokedAt: new Date() },
    });
  },

  async findValidRefreshToken(tokenHash: string) {
    return prisma.platformRefreshToken.findFirst({
      where: { tokenHash, revokedAt: null, expiresAt: { gt: new Date() }, platformUser: { isActive: true } },
      include: { platformUser: true },
    });
  },

  async updateLastLogin(platformUserId: string) {
    await prisma.platformUser.update({
      where: { id: platformUserId },
      data: { lastLoginAt: new Date() },
    });
  },
};

// ─── Tenants ────────────────────────────────────────────────────────────────

interface CreateTenantInput {
  slug: string;
  name: string;
  contactEmail?: string | null;
  contactPhone?: string | null;
  gstNumber?: string | null;
  planCode: string;
  trialEndsAt?: string | null;
  owner: {
    username: string;
    password: string;
    fullName: string;
    email?: string | null;
    phone: string;
  };
  initialShop?: ShopInput;
}

interface ShopInput {
  code: string;
  name: string;
  gstNumber: string;
  panNumber: string;
  addressLine1: string;
  city: string;
  state: string;
  pincode: string;
  phone: string;
}

/** Creating a business writes its roles too, which on a slow link can pass Prisma's 5 s default. */
const ONBOARD_TIMEOUT_MS = 30_000;

export const tenantsService = {
  async list(filter?: { status?: string; q?: string }) {
    return prisma.tenant.findMany({
      where: {
        ...(filter?.status ? { status: filter.status as any } : {}),
        ...(filter?.q
          ? {
              OR: [
                { name: { contains: filter.q, mode: 'insensitive' as const } },
                { slug: { contains: filter.q, mode: 'insensitive' as const } },
                { contactEmail: { contains: filter.q, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      include: {
        plan: { select: { id: true, code: true, name: true } },
        _count: { select: { shops: true, users: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  async getById(id: string) {
    return prisma.tenant.findUnique({
      where: { id },
      include: {
        plan: true,
        features: true,
        _count: { select: { shops: true, users: true, customers: true, saleRecords: true } },
      },
    });
  },

  /**
   * Onboard a new tenant atomically: the business, its standard roles, an
   * Owner who holds the Owner role, and optionally its first shop. Signing in
   * needs a shop, so without one the owner waits until `addShop` adds it.
   *
   * Returns the created tenant + the seeded owner user (without password
   * hash). The temporary password is returned in the response so the
   * platform admin can hand it to the customer through a side channel —
   * we never store or email it.
   */
  async create(input: CreateTenantInput, platformUserId: string) {
    const plan = await prisma.plan.findUnique({
      where: { code: input.planCode },
      select: { id: true, code: true, name: true },
    });
    if (!plan) {
      throw new Error(`Plan '${input.planCode}' not found`);
    }

    // Pre-flight slug uniqueness so we get a clean 400 (not an opaque P2002).
    const existing = await prisma.tenant.findUnique({
      where: { slug: input.slug },
      select: { id: true },
    });
    if (existing) {
      throw new Error(`Tenant slug '${input.slug}' is already taken`);
    }

    const passwordHash = await bcrypt.hash(input.owner.password, SALT_ROUNDS);

    return prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: {
          slug: input.slug,
          name: input.name,
          contactEmail: input.contactEmail ?? null,
          contactPhone: input.contactPhone ?? null,
          gstNumber: input.gstNumber ?? null,
          planId: plan.id,
          trialEndsAt: input.trialEndsAt ? new Date(input.trialEndsAt) : null,
          status: input.trialEndsAt ? 'trial' : 'active',
        },
      });

      // Optional first shop.
      let firstShop = null;
      if (input.initialShop) {
        firstShop = await tx.shop.create({ data: { ...input.initialShop, tenantId: tenant.id } });
      }

      const roleIds = await ensureDefaultRoles(tx, tenant.id);

      // Initial Owner user. The role row is what grants access; `role` is a label.
      const owner = await tx.user.create({
        data: {
          tenantId: tenant.id,
          username: input.owner.username,
          passwordHash,
          fullName: input.owner.fullName,
          email: input.owner.email ?? null,
          phone: input.owner.phone,
          role: OWNER_ROLE_CODE,
          roleId: roleIds[OWNER_ROLE_CODE],
        },
      });

      if (firstShop) {
        await tx.userShop.create({
          data: {
            tenantId: tenant.id,
            userId: owner.id,
            shopId: firstShop.id,
            isPrimary: true,
          },
        });
      }

      // Audit log
      await tx.platformAuditLog.create({
        data: {
          platformUserId,
          tenantId: tenant.id,
          action: 'tenant.create',
          entityType: 'tenant',
          entityId: tenant.id,
          newValues: {
            slug: tenant.slug,
            name: tenant.name,
            planCode: plan.code,
            ownerUsername: owner.username,
            initialShopCode: input.initialShop?.code ?? null,
          },
        },
      });

      return {
        tenant,
        owner: {
          id: owner.id,
          username: owner.username,
          fullName: owner.fullName,
          role: owner.role,
        },
        initialShop: firstShop
          ? { id: firstShop.id, code: firstShop.code, name: firstShop.name }
          : null,
      };
    }, { timeout: ONBOARD_TIMEOUT_MS });
  },

  /**
   * Adds a shop to a business. Active Owners who have no shop yet get this one,
   * so that they can sign in; otherwise the Owner decides in Settings who works
   * there.
   */
  async addShop(tenantId: string, input: ShopInput, platformUserId: string) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true } });
    if (!tenant) throw new Error('Tenant not found');

    try {
      return await prisma.$transaction(async (tx) => {
        const shop = await tx.shop.create({ data: { ...input, tenantId } });
        const waiting = await tx.user.findMany({
          where: {
            tenantId,
            isActive: true,
            userShops: { none: {} },
            OR: [{ customRole: { code: OWNER_ROLE_CODE } }, { role: OWNER_ROLE_CODE, roleId: null }],
          },
          select: { id: true },
        });
        await tx.userShop.createMany({
          data: waiting.map((owner) => ({ tenantId, userId: owner.id, shopId: shop.id, isPrimary: true })),
        });
        await tx.platformAuditLog.create({
          data: {
            platformUserId,
            tenantId,
            action: 'tenant.shop.create',
            entityType: 'shop',
            entityId: shop.id,
            newValues: { code: shop.code, name: shop.name },
          },
        });
        return { id: shop.id, code: shop.code, name: shop.name };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new Error('This business already has a shop with that code or GST number');
      }
      throw error;
    }
  },

  async update(
    id: string,
    input: {
      name?: string;
      contactEmail?: string | null;
      contactPhone?: string | null;
      gstNumber?: string | null;
      status?: 'active' | 'trial' | 'suspended' | 'cancelled';
      planCode?: string;
      trialEndsAt?: string | null;
      customDomain?: string | null;
    },
    platformUserId: string,
  ) {
    const existing = await prisma.tenant.findUnique({ where: { id } });
    if (!existing) throw new Error('Tenant not found');

    let planId: string | undefined;
    if (input.planCode) {
      const plan = await prisma.plan.findUnique({ where: { code: input.planCode } });
      if (!plan) throw new Error(`Plan '${input.planCode}' not found`);
      planId = plan.id;
    }

    const updated = await prisma.tenant.update({
      where: { id },
      data: {
        name: input.name,
        contactEmail: input.contactEmail,
        contactPhone: input.contactPhone,
        gstNumber: input.gstNumber,
        status: input.status,
        planId,
        trialEndsAt: input.trialEndsAt ? new Date(input.trialEndsAt) : input.trialEndsAt,
        customDomain: input.customDomain,
      },
    });

    await prisma.platformAuditLog.create({
      data: {
        platformUserId,
        tenantId: id,
        action: 'tenant.update',
        entityType: 'tenant',
        entityId: id,
        oldValues: existing as any,
        newValues: input as any,
      },
    });

    // Tenant cache + feature cache may now be stale (plan change, etc.).
    invalidateTenantCache(existing.slug);
    if (updated.slug !== existing.slug) invalidateTenantCache(updated.slug);
    invalidateFeatureCache(id);

    return updated;
  },

  // ── Feature overrides ────────────────────────────────────────────────────
  async listFeatures(tenantId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { planId: true },
    });
    if (!tenant) throw new Error('Tenant not found');

    const [planFeatures, overrides] = await Promise.all([
      prisma.planFeature.findMany({ where: { planId: tenant.planId } }),
      prisma.tenantFeature.findMany({ where: { tenantId } }),
    ]);

    // Merge into a per-key effective view.
    const map = new Map<
      string,
      {
        featureKey: string;
        enabled: boolean;
        valueJson: unknown;
        source: 'plan' | 'override';
        note: string | null;
      }
    >();
    for (const k of ALL_FEATURE_KEYS) {
      // Default disabled if neither plan nor override defines it.
      map.set(k, { featureKey: k, enabled: false, valueJson: null, source: 'plan', note: null });
    }
    for (const pf of planFeatures) {
      map.set(pf.featureKey, {
        featureKey: pf.featureKey,
        enabled: pf.enabled,
        valueJson: pf.valueJson,
        source: 'plan',
        note: null,
      });
    }
    for (const tf of overrides) {
      map.set(tf.featureKey, {
        featureKey: tf.featureKey,
        enabled: tf.enabled,
        valueJson: tf.valueJson,
        source: 'override',
        note: tf.note ?? null,
      });
    }
    return Array.from(map.values()).sort((a, b) => a.featureKey.localeCompare(b.featureKey));
  },

  async upsertFeature(
    tenantId: string,
    input: { featureKey: string; enabled: boolean; valueJson?: unknown; note?: string | null },
    platformUserId: string,
  ) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new Error('Tenant not found');

    const upserted = await prisma.tenantFeature.upsert({
      where: { tenantId_featureKey: { tenantId, featureKey: input.featureKey } },
      update: {
        enabled: input.enabled,
        valueJson: (input.valueJson ?? null) as any,
        note: input.note ?? null,
      },
      create: {
        tenantId,
        featureKey: input.featureKey,
        enabled: input.enabled,
        valueJson: (input.valueJson ?? null) as any,
        note: input.note ?? null,
      },
    });

    await prisma.platformAuditLog.create({
      data: {
        platformUserId,
        tenantId,
        action: 'tenant.feature.upsert',
        entityType: 'tenant_feature',
        entityId: upserted.id,
        newValues: input as any,
      },
    });

    invalidateFeatureCache(tenantId);
    return upserted;
  },

  async deleteFeatureOverride(tenantId: string, featureKey: string, platformUserId: string) {
    await prisma.tenantFeature
      .delete({ where: { tenantId_featureKey: { tenantId, featureKey } } })
      .catch(() => {});

    await prisma.platformAuditLog.create({
      data: {
        platformUserId,
        tenantId,
        action: 'tenant.feature.delete',
        entityType: 'tenant_feature',
        entityId: featureKey,
      },
    });

    invalidateFeatureCache(tenantId);
  },

  /**
   * Generate a one-time temporary password for the tenant owner. An owner
   * onboarded before roles were set up is given them too, or the new password
   * would open an account that can do nothing.
   */
  async resetOwnerPassword(tenantId: string, platformUserId: string) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new Error('Tenant not found');

    // Whoever holds the Owner role now. The old `role` label outlives a change
    // of role, so it counts only for someone never given a role row, which is
    // how a newly onboarded business's owner starts.
    const oldest = (who: Prisma.UserWhereInput) =>
      prisma.user.findFirst({ where: { tenantId, isActive: true, ...who }, orderBy: { createdAt: 'asc' } });
    const holder = await oldest({ customRole: { code: OWNER_ROLE_CODE } });
    const owner = holder ?? (await oldest({ role: 'owner', roleId: null }));
    if (!owner) throw new Error('Tenant has no active owner user');

    const tempPassword = crypto.randomBytes(12).toString('base64url').slice(0, 16);
    const hash = await bcrypt.hash(tempPassword, SALT_ROUNDS);

    await prisma.$transaction(async (tx) => {
      const roleId = holder ? undefined : (await ensureDefaultRoles(tx, tenantId))[OWNER_ROLE_CODE];
      await tx.user.update({ where: { id: owner.id }, data: { passwordHash: hash, roleId } });
      await tx.refreshToken.updateMany({
        where: { userId: owner.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.platformAuditLog.create({
        data: {
          platformUserId,
          tenantId,
          action: 'tenant.owner_password_reset',
          entityType: 'user',
          entityId: owner.id,
          ...(roleId ? { newValues: { ownerRoleAssigned: true } } : {}),
        },
      });
    }, { timeout: ONBOARD_TIMEOUT_MS });
    invalidatePermissionCache({ userId: owner.id });

    return { username: owner.username, temporaryPassword: tempPassword };
  },
};

// ─── Plans ──────────────────────────────────────────────────────────────────

export const plansService = {
  async list() {
    return prisma.plan.findMany({
      include: { features: true, _count: { select: { tenants: true } } },
      orderBy: { priceMonthly: 'asc' },
    });
  },

  async getByCode(code: string) {
    return prisma.plan.findUnique({
      where: { code },
      include: { features: true, _count: { select: { tenants: true } } },
    });
  },

  async create(
    input: {
      code: string;
      name: string;
      description?: string | null;
      priceMonthly: number;
      priceYearly: number;
      isPublic: boolean;
      isActive: boolean;
    },
    platformUserId: string,
  ) {
    const plan = await prisma.plan.create({
      data: {
        code: input.code,
        name: input.name,
        description: input.description ?? null,
        priceMonthly: input.priceMonthly,
        priceYearly: input.priceYearly,
        isPublic: input.isPublic,
        isActive: input.isActive,
      },
    });

    // Seed all known feature keys as disabled — admin must opt-in features
    // per plan via setFeature.
    await prisma.planFeature.createMany({
      data: ALL_FEATURE_KEYS.map((k) => ({
        planId: plan.id,
        featureKey: k,
        enabled: false,
        valueJson: Prisma.DbNull,
      })),
    });

    await prisma.platformAuditLog.create({
      data: {
        platformUserId,
        action: 'plan.create',
        entityType: 'plan',
        entityId: plan.id,
        newValues: input as any,
      },
    });
    return plan;
  },

  async update(
    id: string,
    input: Partial<{
      name: string;
      description: string | null;
      priceMonthly: number;
      priceYearly: number;
      isPublic: boolean;
      isActive: boolean;
    }>,
    platformUserId: string,
  ) {
    const updated = await prisma.plan.update({
      where: { id },
      data: input,
    });
    await prisma.platformAuditLog.create({
      data: {
        platformUserId,
        action: 'plan.update',
        entityType: 'plan',
        entityId: id,
        newValues: input as any,
      },
    });
    // Tenants on this plan may have changed effective features.
    invalidateFeatureCache();
    return updated;
  },

  async setFeature(
    planId: string,
    input: { featureKey: string; enabled: boolean; valueJson?: unknown },
    platformUserId: string,
  ) {
    const upserted = await prisma.planFeature.upsert({
      where: { planId_featureKey: { planId, featureKey: input.featureKey } },
      update: { enabled: input.enabled, valueJson: (input.valueJson ?? null) as any },
      create: {
        planId,
        featureKey: input.featureKey,
        enabled: input.enabled,
        valueJson: (input.valueJson ?? null) as any,
      },
    });
    await prisma.platformAuditLog.create({
      data: {
        platformUserId,
        action: 'plan.feature.set',
        entityType: 'plan_feature',
        entityId: upserted.id,
        newValues: input as any,
      },
    });
    invalidateFeatureCache();
    return upserted;
  },
};

// Re-export for type discoverability in tests / docs.
export { FeatureKey };
