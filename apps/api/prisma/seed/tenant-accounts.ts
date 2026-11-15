/**
 * Declarative tenant accounts: create/update the people who use a tenant,
 * their role and shops, and the tenant's role grants, from a JSON file kept
 * outside the repository (it names real staff). Passwords are generated here
 * and returned to the caller, never read from or written to the file.
 *
 * Used by apply-tenant-accounts.ts; see docs/features/deployment-and-release.md.
 */
import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { Prisma, PrismaClient, UserRole } from '@prisma/client';
import { ALL_PERMISSION_KEYS } from '@retailerp/shared-types';

const LEGACY_ROLES = ['owner', 'admin', 'accountant', 'others', 'employee'] as const;
const PERMISSION_KEYS = new Set(ALL_PERMISSION_KEYS);
const permissionKey = z.string().refine((k) => PERMISSION_KEYS.has(k), (k) => ({ message: `Unknown permission ${k}` }));

export const accountsPlanSchema = z.object({
  tenant: z.string().min(1),
  roles: z
    .record(
      z.object({
        name: z.string().min(1).optional(),
        description: z.string().optional(),
        /** Legacy `users.role` value for people with this role (custom roles only). */
        legacyRole: z.enum(LEGACY_ROLES).optional(),
        /** New role only: start from this role's current grants. */
        copyFrom: z.string().optional(),
        grant: z.array(permissionKey).default([]),
        revoke: z.array(permissionKey).default([]),
      }),
    )
    .default({}),
  users: z
    .array(
      z.object({
        username: z.string().regex(/^[a-z][a-z0-9._-]{2,99}$/, 'Usernames are lowercase letters, digits, . _ -'),
        fullName: z.string().min(1).max(200),
        role: z.string().min(1),
        /** Shop codes; the first is the user's primary shop. */
        shops: z.array(z.string().min(1)).min(1),
        phone: z.string().max(15).optional(),
        email: z.string().email().optional(),
      }),
    )
    .min(1),
});
export type AccountsPlan = z.infer<typeof accountsPlanSchema>;

export interface AccountsOptions {
  /** Give existing listed users a new password too (new users always get one). */
  resetPasswords?: boolean;
  /** Switch off every other user of the tenant and end their sessions. */
  deactivateUnlisted?: boolean;
  /** Placeholder for the required phone column when none is given. */
  defaultPhone?: string;
  /** Work everything out inside the transaction, then roll it back. */
  dryRun?: boolean;
}

class DryRunRollback extends Error {}

export interface AccountsReport {
  created: string[];
  updated: string[];
  deactivated: string[];
  roleChanges: Array<{ role: string; added: string[]; removed: string[]; created: boolean }>;
  passwords: Array<{ username: string; fullName: string; password: string }>;
}

const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** 12 random characters as xxxx-xxxx-xxxx (~59 bits); no look-alike characters. */
export function generatePassword(): string {
  const chars = Array.from({ length: 12 }, () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]);
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8)].map((g) => g.join('')).join('-');
}

function legacyRoleFor(code: string, plan: AccountsPlan): UserRole {
  if ((LEGACY_ROLES as readonly string[]).includes(code)) return code as UserRole;
  const legacy = plan.roles[code]?.legacyRole;
  if (!legacy) throw new Error(`Role ${code} needs "legacyRole" in the accounts file.`);
  return legacy as UserRole;
}

/**
 * Applies `plan` in one transaction on the base (unscoped) client; every
 * query names the tenant explicitly. Throws before writing anything when the
 * file refers to unknown shops or roles.
 */
export async function applyTenantAccounts(
  db: PrismaClient,
  plan: AccountsPlan,
  options: AccountsOptions = {},
): Promise<AccountsReport> {
  const report: AccountsReport = { created: [], updated: [], deactivated: [], roleChanges: [], passwords: [] };
  const usernames = plan.users.map((u) => u.username);
  const duplicate = usernames.find((u, i) => usernames.indexOf(u) !== i);
  if (duplicate) throw new Error(`User ${duplicate} is listed twice.`);

  // Hash outside the transaction; bcrypt is slow on purpose.
  const tenant = await db.tenant.findUnique({ where: { slug: plan.tenant } });
  if (!tenant) throw new Error(`Tenant ${plan.tenant} not found.`);
  const tenantId = tenant.id;
  const existingUsers = await db.user.findMany({ where: { tenantId, username: { in: usernames } }, select: { username: true } });
  const existing = new Set(existingUsers.map((u) => u.username));
  const newPasswords = new Map<string, { password: string; hash: string }>();
  for (const u of plan.users) {
    if (existing.has(u.username) && !options.resetPasswords) continue;
    const password = generatePassword();
    newPasswords.set(u.username, { password, hash: await bcrypt.hash(password, 10) });
  }

  await db.$transaction(
    async (tx) => {
      const shops = await tx.shop.findMany({ where: { tenantId }, select: { id: true, code: true } });
      const shopId = new Map(shops.map((s) => [s.code, s.id]));
      for (const u of plan.users) {
        for (const code of u.shops) if (!shopId.has(code)) throw new Error(`${u.username}: shop ${code} not found.`);
      }

      // Permission catalogue rows are global; make sure every key used exists.
      const keys = new Set<string>();
      for (const r of Object.values(plan.roles)) for (const k of [...r.grant, ...r.revoke]) keys.add(k);
      for (const key of keys) {
        await tx.permission.upsert({ where: { key }, update: {}, create: { key, module: key.split('.')[0] } });
      }
      const permissionIds = new Map(
        (await tx.permission.findMany({ where: { key: { in: [...keys] } }, select: { id: true, key: true } })).map((p) => [p.key, p.id]),
      );

      for (const [code, spec] of Object.entries(plan.roles)) {
        let role = await tx.role.findUnique({ where: { tenantId_code: { tenantId, code } } });
        const created = !role;
        let current = new Set<string>();
        if (!role) {
          role = await tx.role.create({
            data: { tenantId, code, name: spec.name ?? code, description: spec.description ?? null, isSystem: false },
          });
          if (spec.copyFrom) {
            const source = await tx.role.findUnique({
              where: { tenantId_code: { tenantId, code: spec.copyFrom } },
              include: { rolePermissions: { select: { permissionId: true } } },
            });
            if (!source) throw new Error(`Role ${code}: copyFrom role ${spec.copyFrom} not found.`);
            await tx.rolePermission.createMany({
              data: source.rolePermissions.map((rp) => ({ tenantId, roleId: role!.id, permissionId: rp.permissionId })),
            });
          }
        } else if (spec.name || spec.description !== undefined) {
          await tx.role.update({
            where: { id: role.id },
            data: { name: spec.name ?? role.name, description: spec.description ?? role.description },
          });
        }
        const granted = await tx.rolePermission.findMany({ where: { roleId: role.id }, include: { permission: { select: { key: true } } } });
        current = new Set(granted.map((g) => g.permission.key));

        const added = spec.grant.filter((k) => !current.has(k));
        const removed = spec.revoke.filter((k) => current.has(k));
        if (added.length > 0) {
          await tx.rolePermission.createMany({
            data: added.map((k) => ({ tenantId, roleId: role!.id, permissionId: permissionIds.get(k)! })),
            skipDuplicates: true,
          });
        }
        if (removed.length > 0) {
          await tx.rolePermission.deleteMany({
            where: { roleId: role.id, permissionId: { in: removed.map((k) => permissionIds.get(k)!) } },
          });
        }
        report.roleChanges.push({ role: code, added, removed, created });
      }

      const roles = await tx.role.findMany({ where: { tenantId }, select: { id: true, code: true } });
      const roleId = new Map(roles.map((r) => [r.code, r.id]));

      for (const u of plan.users) {
        if (!roleId.has(u.role)) throw new Error(`${u.username}: role ${u.role} not found.`);
        const legacy = legacyRoleFor(u.role, plan);
        const secret = newPasswords.get(u.username);
        const fields = {
          fullName: u.fullName,
          role: legacy,
          roleId: roleId.get(u.role)!,
          isActive: true,
          isMobileOnly: legacy === 'employee',
          ...(u.email ? { email: u.email } : {}),
          ...(secret ? { passwordHash: secret.hash } : {}),
        } satisfies Prisma.UserUncheckedUpdateInput;

        const found = await tx.user.findUnique({ where: { tenantId_username: { tenantId, username: u.username } } });
        const user = found
          ? await tx.user.update({ where: { id: found.id }, data: { ...fields, ...(u.phone ? { phone: u.phone } : {}) } })
          : await tx.user.create({
              data: {
                ...fields,
                tenantId,
                username: u.username,
                phone: u.phone ?? options.defaultPhone ?? '0000000000',
                passwordHash: secret!.hash,
              },
            });
        (found ? report.updated : report.created).push(u.username);
        if (secret) {
          report.passwords.push({ username: u.username, fullName: u.fullName, password: secret.password });
          await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
        }

        const wanted = u.shops.map((code) => shopId.get(code)!);
        await tx.userShop.deleteMany({ where: { userId: user.id, shopId: { notIn: wanted } } });
        for (const [index, id] of wanted.entries()) {
          await tx.userShop.upsert({
            where: { userId_shopId: { userId: user.id, shopId: id } },
            update: { isPrimary: index === 0 },
            create: { tenantId, userId: user.id, shopId: id, isPrimary: index === 0 },
          });
        }
      }

      if (options.deactivateUnlisted) {
        const others = await tx.user.findMany({
          where: { tenantId, username: { notIn: usernames }, isActive: true },
          select: { id: true, username: true },
        });
        if (others.length > 0) {
          const ids = others.map((o) => o.id);
          await tx.user.updateMany({ where: { id: { in: ids } }, data: { isActive: false } });
          await tx.refreshToken.updateMany({ where: { userId: { in: ids }, revokedAt: null }, data: { revokedAt: new Date() } });
          report.deactivated.push(...others.map((o) => o.username));
        }
      }
      if (options.dryRun) throw new DryRunRollback();
    },
    { timeout: 120_000 },
  ).catch((error) => {
    if (!(error instanceof DryRunRollback)) throw error;
  });

  return report;
}
