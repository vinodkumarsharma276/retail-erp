import bcrypt from 'bcryptjs';
import type { Prisma } from '@prisma/client';
import { prisma, tenantStamped } from '../../config/database.js';
import { tenantContext } from '../../config/tenant-context.js';
import {
  hasShop,
  labelFor,
  loadStanding,
  removingAnOwner,
  requireAssignable,
  requireManageable,
  requireShopChange,
} from '../roles/owner-protection.js';

const SALT_ROUNDS = 10;

export const usersService = {
  async list(options: {
    page: number;
    pageSize: number;
    skip: number;
    take: number;
    shopId?: string;
    role?: string;
    search?: string;
  }) {
    const where: Record<string, unknown> = {};

    if (options.role) {
      where.role = options.role;
    }

    if (options.search) {
      where.OR = [
        { username: { contains: options.search, mode: 'insensitive' } },
        { fullName: { contains: options.search, mode: 'insensitive' } },
      ];
    }

    if (options.shopId) {
      where.userShops = {
        some: { shopId: options.shopId },
      };
    }

    const [users, totalItems] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true,
          username: true,
          fullName: true,
          email: true,
          phone: true,
          role: true,
          isMobileOnly: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
          userShops: {
            include: {
              shop: {
                select: { id: true, name: true, code: true },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: options.skip,
        take: options.take,
      }),
      prisma.user.count({ where }),
    ]);

    return { users, totalItems };
  },

  async getById(id: string) {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        phone: true,
        role: true,
        isMobileOnly: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
        userShops: {
          include: {
            shop: {
              select: { id: true, name: true, code: true },
            },
          },
        },
      },
    });
    return user;
  },

  async create(actorId: string, data: {
    username: string;
    password: string;
    fullName: string;
    email?: string | null;
    phone: string;
    role?: string;
    roleId?: string;
    isMobileOnly?: boolean;
    shopIds: string[];
  }) {
    // Check for duplicate username (unique per tenant; the scoped client adds the tenant)
    const existing = await prisma.user.findFirst({
      where: { username: data.username },
    });
    if (existing) {
      throw new Error('Username already exists');
    }

    const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);

    // Nested creates aren't stamped by the scoped client, so set the tenant explicitly.
    const tenantId = tenantContext.currentTenantId();
    if (!tenantId) {
      throw new Error('No tenant in context');
    }
    // Grants come from the tenant's role row; the legacy enum alone grants nothing.
    const role = await prisma.role.findFirst({
      where: data.roleId ? { id: data.roleId } : { code: data.role },
      select: { id: true, code: true, rolePermissions: { select: { permission: { select: { key: true } } } } },
    });
    if (!role) {
      throw new Error(`Role ${data.role ?? data.roleId} not found`);
    }
    const actor = await loadStanding(actorId);
    requireAssignable(actor, role, role.rolePermissions.map((rp) => rp.permission.key));
    const shopIds = [...new Set(data.shopIds)];
    await requireShopChange(prisma, actor, [], shopIds);

    const user = await prisma.user.create({
      data: {
        tenantId,
        username: data.username,
        passwordHash,
        fullName: data.fullName,
        email: data.email,
        phone: data.phone,
        role: labelFor(role),
        roleId: role.id,
        isMobileOnly: data.isMobileOnly ?? false,
        userShops: {
          create: shopIds.map((shopId, index) => ({
            tenantId,
            shopId,
            isPrimary: index === 0, // First shop is primary
          })),
        },
      },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        phone: true,
        role: true,
        isMobileOnly: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        userShops: {
          include: {
            shop: {
              select: { id: true, name: true, code: true },
            },
          },
        },
      },
    });

    return user;
  },

  async update(
    actorId: string,
    id: string,
    data: {
      fullName?: string;
      email?: string | null;
      phone?: string;
      isMobileOnly?: boolean;
      isActive?: boolean;
    },
  ) {
    const existing = await prisma.user.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }
    const { target } = await requireManageable(actorId, id);

    const save = (db: Prisma.TransactionClient) => db.user.update({
      where: { id },
      data: {
        fullName: data.fullName,
        email: data.email,
        phone: data.phone,
        isMobileOnly: data.isMobileOnly,
        isActive: data.isActive,
      },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        phone: true,
        role: true,
        isMobileOnly: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
        userShops: {
          include: {
            shop: {
              select: { id: true, name: true, code: true },
            },
          },
        },
      },
    });

    const updated =
      data.isActive === false && target.isOwner && target.isActive ? await removingAnOwner(id, save) : await save(prisma);

    if (data.isActive === false) {
      await prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    return updated;
  },

  async softDelete(actorId: string, id: string) {
    const existing = await prisma.user.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }
    const { target } = await requireManageable(actorId, id);

    const switchOff = (db: Prisma.TransactionClient) => db.user.update({
      where: { id },
      data: { isActive: false },
      select: {
        id: true,
        username: true,
        fullName: true,
        isActive: true,
      },
    });

    const updated = target.isOwner && target.isActive ? await removingAnOwner(id, switchOff) : await switchOff(prisma);

    // Revoke all refresh tokens when user is deactivated
    await prisma.refreshToken.updateMany({
      where: { userId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return updated;
  },

  /** The business's active shops, marking the ones this person may give to others. */
  async assignableShops(actorId: string) {
    const [actor, shops] = await Promise.all([
      loadStanding(actorId),
      prisma.shop.findMany({ where: { isActive: true }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
    ]);
    return shops.map((shop) => ({ ...shop, canAssign: hasShop(actor, shop.id) }));
  },

  /** Replaces someone's shops, all or nothing. The first one is their login shop. */
  async assignShops(actorId: string, userId: string, wanted: string[]) {
    const existing = await prisma.user.findUnique({ where: { id: userId } });
    if (!existing) {
      return null;
    }
    const { actor } = await requireManageable(actorId, userId);
    const shopIds = [...new Set(wanted)];

    await prisma.$transaction(async (tx) => {
      // Two changes to one person at once are made one after the other.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const had = (await tx.userShop.findMany({ where: { userId }, select: { shopId: true } })).map((s) => s.shopId);
      await requireShopChange(tx, actor, had, shopIds);

      await tx.userShop.deleteMany({ where: { userId } });
      await tx.userShop.createMany({
        data: tenantStamped<Prisma.UserShopCreateManyInput>(
          shopIds.map((shopId, index) => ({
            userId,
            shopId,
            isPrimary: index === 0,
          })),
        ),
      });
    });

    // Return updated user with shops
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        phone: true,
        role: true,
        isMobileOnly: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        userShops: {
          include: {
            shop: {
              select: { id: true, name: true, code: true },
            },
          },
        },
      },
    });

    return user;
  },
};
