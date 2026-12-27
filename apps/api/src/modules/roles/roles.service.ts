import { prisma, tenantStamped } from '../../config/database.js';
import type { Prisma } from '@prisma/client';
import { invalidatePermissionCache, loadPermissionsForRole } from '../../middleware/permissions.js';
import { PERMISSION_GROUPS } from '@retailerp/shared-types';
import {
  AccountRuleError,
  canAssignRole,
  canHandOut,
  canManage,
  canSetPassword,
  countActiveOwners,
  isOwnerRole,
  loadStanding,
  removingAnOwner,
  requireAssignable,
  requireHandOut,
  requireManageable,
  standingOf,
  standingSelect,
} from './owner-protection.js';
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

const withKeys = { rolePermissions: { select: { permission: { select: { key: true } } } } } as const;
const keysOf = (role: { rolePermissions: { permission: { key: string } }[] }) =>
  role.rolePermissions.map((rp) => rp.permission.key);

export const rolesService = {
  /** The permission catalog, marking what this person may give to others. */
  async listGroups(actorId: string) {
    const actor = await loadStanding(actorId);
    return PERMISSION_GROUPS.map((g) => ({
      ...g,
      permissions: g.permissions.map((p) => ({ ...p, canGrant: canHandOut(actor, [p.key]) })),
    }));
  },

  async listRoles(actorId: string) {
    const actor = await loadStanding(actorId);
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
      permissions: keysOf(r),
      access: { edit: actor.isOwner || !isOwnerRole(r), handOut: canAssignRole(actor, r, keysOf(r)) },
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

  async updateRole(actorId: string, id: string, input: { name?: string; description?: string; isActive?: boolean }) {
    const role = await prisma.role.findUnique({ where: { id }, include: withKeys });
    if (!role) throw new Error('Role not found');
    const actor = await loadStanding(actorId);
    if (isOwnerRole(role) && !actor.isOwner) throw new AccountRuleError('Only an Owner can change the Owner role');
    // Switching a role back on gives its permissions to everyone who holds it.
    if (input.isActive && !role.isActive) requireHandOut(actor, keysOf(role));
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

  async setRolePermissions(actorId: string, roleId: string, permissionKeys: string[]) {
    const role = await prisma.role.findUnique({ where: { id: roleId }, include: withKeys });
    if (!role) throw new AccountRuleError('Role not found', 404);
    const actor = await loadStanding(actorId);
    if (isOwnerRole(role) && !actor.isOwner) throw new AccountRuleError('Only an Owner can change the Owner role');
    const perms = await prisma.permission.findMany({
      where: { key: { in: permissionKeys } },
      select: { id: true, key: true },
    });
    const had = new Set(keysOf(role));
    requireHandOut(actor, perms.map((p) => p.key).filter((k) => !had.has(k)));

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

  async cloneRole(actorId: string, sourceRoleId: string, newCode: string, newName: string) {
    const source = await prisma.role.findUnique({
      where: { id: sourceRoleId },
      include: { rolePermissions: { include: { permission: { select: { key: true } } } } },
    });
    if (!source) throw new AccountRuleError('Source role not found', 404);
    requireHandOut(await loadStanding(actorId), keysOf(source));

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

  /** `canResetPasswords`: the caller holds `users.reset_password`. */
  async listUsers(actorId: string, canResetPasswords: boolean) {
    const [actor, activeOwners] = await Promise.all([loadStanding(actorId), countActiveOwners(prisma)]);
    const users = await prisma.user.findMany({
      orderBy: [{ role: 'asc' }, { username: 'asc' }],
      select: {
        ...standingSelect,
        id: true,
        username: true,
        passwordHash: true,
        fullName: true,
        email: true,
        phone: true,
        role: true,
        roleId: true,
        isMobileOnly: true,
        lastLoginAt: true,
        customRole: { select: { ...standingSelect.customRole.select, id: true, name: true } },
        userShops: {
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
          select: {
            isPrimary: true,
            shop: { select: { id: true, code: true, name: true } },
          },
        },
      },
    });

    // Someone still on the seeded default password is pointed out, but only to
    // a person who could set that password anyway: it is a way into the account.
    return Promise.all(
      users.map(async (u) => {
        const { passwordHash, permissionOverrides: _overrides, customRole, ...rest } = u;
        const target = standingOf(u);
        const manage = canManage(actor, target);
        const resetPassword = canSetPassword(actor, target);
        const showPassword = canResetPasswords && resetPassword && (await isSeedDefaultPassword(passwordHash));
        return {
          ...rest,
          customRole: customRole && { id: customRole.id, code: customRole.code, name: customRole.name },
          knownPassword: showPassword ? SEED_DEFAULT_PASSWORD : null,
          access: {
            manage,
            changeRole: manage && !(target.isOwner && target.isActive && activeOwners === 1),
            resetPassword,
          },
        };
      }),
    );
  },

  async assignUserRole(actorId: string, userId: string, roleId: string | null) {
    const { actor, target } = await requireManageable(actorId, userId);
    let staysOwner = false;
    let legacyRole: 'owner' | 'admin' | 'accountant' | 'others' | 'employee' | undefined;
    if (roleId) {
      const role = await prisma.role.findUnique({ where: { id: roleId }, include: withKeys });
      if (!role) throw new Error('Role not found');
      requireAssignable(actor, role, keysOf(role));
      staysOwner = isOwnerRole(role);
      // Mirror the legacy enum when the assigned role is one of the system roles.
      if (['owner', 'admin', 'accountant', 'others', 'employee'].includes(role.code)) {
        legacyRole = role.code as typeof legacyRole;
      }
    }
    const save = (db: Prisma.TransactionClient) => db.user.update({
      where: { id: userId },
      data: {
        roleId,
        ...(legacyRole ? { role: legacyRole } : {}),
      },
    });
    const updated =
      target.isOwner && target.isActive && !staysOwner ? await removingAnOwner(userId, save) : await save(prisma);
    // The user's effective permissions just changed — drop their cached set.
    invalidatePermissionCache({ userId });
    return updated;
  },

  async resetPassword(actorId: string, userId: string, newPasswordOverride?: string) {
    const { actor, target } = await requireManageable(actorId, userId);
    if (!canSetPassword(actor, target)) {
      throw new AccountRuleError('Only an Owner can reset this password: the account has access you do not have');
    }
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
    const { actor, target } = await requireManageable(actorId, userId);
    const conflict = grants.find((k) => denies.includes(k));
    if (conflict) {
      throw new Error(`Permission '${conflict}' cannot be both granted and denied`);
    }

    // Lifting a block gives access just as allowing something does, so compare
    // what they would end up with against what they have now.
    requireHandOut(
      actor,
      new Set([...target.ownerLevelFromRole, ...grants].filter((k) => !denies.includes(k) && !target.ownerLevel.has(k))),
    );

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
