import { prisma, tenantStamped } from '../../config/database.js';
import type { Prisma } from '@prisma/client';
import { invalidatePermissionCache, loadPermissionsForRole } from '../../middleware/permissions.js';
import { PERMISSION_GROUPS } from '@retailerp/shared-types';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

const SEED_DEFAULT_PASSWORD = 'RetailERP@2026';

/**
 * passwordHash → "is it the seed default?". bcrypt is slow on purpose (~90 ms
 * per check), so checking every user on each list load took seconds. A hash
 * changes whenever the password does, so a cached answer never goes stale.
 */
const seedDefaultByHash = new Map<string, boolean>();
const SEED_DEFAULT_CACHE_MAX = 10_000;

async function isSeedDefaultPassword(passwordHash: string): Promise<boolean> {
  const cached = seedDefaultByHash.get(passwordHash);
  if (cached !== undefined) return cached;
  const result = await bcrypt.compare(SEED_DEFAULT_PASSWORD, passwordHash);
  if (seedDefaultByHash.size >= SEED_DEFAULT_CACHE_MAX) seedDefaultByHash.clear();
  seedDefaultByHash.set(passwordHash, result);
  return result;
}

/** Generate a memorable random password: e.g. "Brave-Otter-7421". */
function generatePassword(): string {
  const adj = ['Brave', 'Quick', 'Calm', 'Bold', 'Bright', 'Lucky', 'Swift', 'Wise', 'Eager', 'Royal'];
  const animal = ['Otter', 'Tiger', 'Falcon', 'Lynx', 'Panda', 'Eagle', 'Wolf', 'Hawk', 'Fox', 'Bear'];
  const a = adj[Math.floor(Math.random() * adj.length)];
  const b = animal[Math.floor(Math.random() * animal.length)];
  const n = 1000 + crypto.randomInt(0, 9000);
  return `${a}-${b}-${n}`;
}

export const rolesService = {
  async listGroups() {
    return PERMISSION_GROUPS;
  },

  async listRoles() {
    const roles = await prisma.role.findMany({
      orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
      include: {
        rolePermissions: { select: { permission: { select: { key: true } } } },
        _count: { select: { users: true } },
      },
    });
    return roles.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description,
      isSystem: r.isSystem,
      isActive: r.isActive,
      userCount: r._count.users,
      permissions: r.rolePermissions.map((rp) => rp.permission.key),
    }));
  },

  async getRole(id: string) {
    const r = await prisma.role.findUnique({
      where: { id },
      include: {
        rolePermissions: { select: { permission: { select: { key: true } } } },
      },
    });
    if (!r) return null;
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description,
      isSystem: r.isSystem,
      isActive: r.isActive,
      permissions: r.rolePermissions.map((rp) => rp.permission.key),
    };
  },

  async createRole(input: { code: string; name: string; description?: string }) {
    return prisma.role.create({
      data: tenantStamped<Prisma.RoleUncheckedCreateInput>({
        code: input.code,
        name: input.name,
        description: input.description ?? null,
        isSystem: false,
      }),
    });
  },

  async updateRole(id: string, input: { name?: string; description?: string; isActive?: boolean }) {
    const role = await prisma.role.findUnique({ where: { id } });
    if (!role) throw new Error('Role not found');
    // Switching a system role off would lock its holders out (Owner included).
    if (role.isSystem && input.isActive === false) throw new Error('System roles cannot be switched off');
    const updated = await prisma.role.update({
      where: { id },
      data: { name: input.name, description: input.description, isActive: input.isActive },
    });
    if (input.isActive !== undefined && input.isActive !== role.isActive) {
      invalidatePermissionCache({ roleId: id });
    }
    return updated;
  },

  async deleteRole(id: string) {
    const role = await prisma.role.findUnique({ where: { id } });
    if (!role) throw new Error('Role not found');
    if (role.isSystem) throw new Error('System roles cannot be deleted');
    const userCount = await prisma.user.count({ where: { roleId: id } });
    if (userCount > 0) throw new Error(`Role is assigned to ${userCount} user(s)`);
    await prisma.role.delete({ where: { id } });
    invalidatePermissionCache({ roleId: id });
  },

  async setRolePermissions(roleId: string, permissionKeys: string[]) {
    const perms = await prisma.permission.findMany({
      where: { key: { in: permissionKeys } },
      select: { id: true, key: true },
    });

    await prisma.$transaction([
      prisma.rolePermission.deleteMany({ where: { roleId } }),
      prisma.rolePermission.createMany({
        data: tenantStamped<Prisma.RolePermissionCreateManyInput>(perms.map((p) => ({ roleId, permissionId: p.id }))),
        skipDuplicates: true,
      }),
    ]);
    invalidatePermissionCache({ roleId });
    return perms.map((p) => p.key);
  },

  async cloneRole(sourceRoleId: string, newCode: string, newName: string) {
    const source = await prisma.role.findUnique({
      where: { id: sourceRoleId },
      include: { rolePermissions: true },
    });
    if (!source) throw new Error('Source role not found');

    return prisma.$transaction(async (tx) => {
      const newRole = await tx.role.create({
        data: tenantStamped<Prisma.RoleUncheckedCreateInput>({
          code: newCode,
          name: newName,
          description: `Cloned from ${source.name}`,
          isSystem: false,
        }),
      });
      if (source.rolePermissions.length > 0) {
        await tx.rolePermission.createMany({
          data: tenantStamped<Prisma.RolePermissionCreateManyInput>(
            source.rolePermissions.map((rp) => ({
              roleId: newRole.id,
              permissionId: rp.permissionId,
            })),
          ),
        });
      }
      return newRole;
    });
  },

  async listUsers() {
    const users = await prisma.user.findMany({
      orderBy: [{ role: 'asc' }, { username: 'asc' }],
      select: {
        id: true,
        username: true,
        passwordHash: true,
        fullName: true,
        email: true,
        phone: true,
        role: true,
        roleId: true,
        isActive: true,
        isMobileOnly: true,
        lastLoginAt: true,
        customRole: { select: { id: true, code: true, name: true } },
        userShops: {
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
          select: {
            isPrimary: true,
            shop: { select: { id: true, code: true, name: true } },
          },
        },
      },
    });

    // Detect users still on the seeded default password so the Owner can see it.
    return Promise.all(
      users.map(async (u) => {
        const stillDefault = await isSeedDefaultPassword(u.passwordHash);
        const { passwordHash, ...rest } = u;
        return {
          ...rest,
          knownPassword: stillDefault ? SEED_DEFAULT_PASSWORD : null,
        };
      }),
    );
  },

  async assignUserRole(userId: string, roleId: string | null) {
    let legacyRole: 'owner' | 'admin' | 'accountant' | 'others' | 'employee' | undefined;
    if (roleId) {
      const role = await prisma.role.findUnique({ where: { id: roleId } });
      if (!role) throw new Error('Role not found');
      // Mirror the legacy enum when the assigned role is one of the system roles.
      if (['owner', 'admin', 'accountant', 'others', 'employee'].includes(role.code)) {
        legacyRole = role.code as typeof legacyRole;
      }
    }
    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        roleId,
        ...(legacyRole ? { role: legacyRole } : {}),
      },
    });
    // The user's effective permissions just changed — drop their cached set.
    invalidatePermissionCache({ userId });
    return updated;
  },

  async resetPassword(userId: string, newPasswordOverride?: string) {
    if (newPasswordOverride !== undefined && newPasswordOverride.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }

    const newPassword = newPasswordOverride ?? generatePassword();
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
    // Revoke all refresh tokens to force re-login.
    await prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { newPassword };
  },

  /**
   * Returns the user's permission picture for the override editor:
   *   - `rolePermissions`: keys granted by the user's role (read-only baseline)
   *   - `grants`: keys force-allowed via per-user override
   *   - `denies`: keys force-revoked via per-user override
   *   - `effective`: the resulting set the system actually checks
   */
  async getUserPermissions(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        roleId: true,
        customRole: { select: { id: true, code: true, name: true } },
        permissionOverrides: {
          select: {
            effect: true,
            permission: { select: { key: true } },
          },
        },
      },
    });
    if (!user) throw new Error('User not found');

    const rolePermissions = user.roleId
      ? Array.from(await loadPermissionsForRole(user.roleId))
      : [];
    const grants = user.permissionOverrides
      .filter((o) => o.effect === 'grant')
      .map((o) => o.permission.key);
    const denies = user.permissionOverrides
      .filter((o) => o.effect === 'deny')
      .map((o) => o.permission.key);

    const effective = new Set(rolePermissions);
    grants.forEach((k) => effective.add(k));
    denies.forEach((k) => effective.delete(k));

    return {
      userId: user.id,
      role: user.customRole,
      rolePermissions,
      grants,
      denies,
      effective: Array.from(effective),
    };
  },

  /**
   * Replace ALL of a user's permission overrides in one call. `grants` and
   * `denies` are arrays of permission keys; anything not listed in either
   * array is removed (so the user goes back to inheriting from the role).
   * A key cannot appear in both arrays — `deny` would always win, but we
   * reject up front to avoid confusing UI state.
   */
  async setUserPermissionOverrides(
    userId: string,
    grants: string[],
    denies: string[],
    actorId: string,
  ) {
    const conflict = grants.find((k) => denies.includes(k));
    if (conflict) {
      throw new Error(`Permission '${conflict}' cannot be both granted and denied`);
    }

    // Resolve keys → ids; ignore unknown keys (catalog can drift between
    // releases). The unique constraint is (userId, permissionId) so we
    // wipe-and-recreate inside a transaction for simplicity.
    const allKeys = Array.from(new Set([...grants, ...denies]));
    const perms = allKeys.length
      ? await prisma.permission.findMany({
          where: { key: { in: allKeys } },
          select: { id: true, key: true },
        })
      : [];
    const idByKey = new Map(perms.map((p) => [p.key, p.id]));

    const rows = [
      ...grants
        .map((k) => idByKey.get(k))
        .filter((id): id is string => Boolean(id))
        .map((id) => ({ userId, permissionId: id, effect: 'grant' as const, createdBy: actorId })),
      ...denies
        .map((k) => idByKey.get(k))
        .filter((id): id is string => Boolean(id))
        .map((id) => ({ userId, permissionId: id, effect: 'deny' as const, createdBy: actorId })),
    ];

    await prisma.$transaction([
      prisma.userPermission.deleteMany({ where: { userId } }),
      ...(rows.length
        ? [prisma.userPermission.createMany({
            data: tenantStamped<Prisma.UserPermissionCreateManyInput>(rows),
            skipDuplicates: true,
          })]
        : []),
    ]);

    invalidatePermissionCache({ userId });
    return rolesService.getUserPermissions(userId);
  },
};
