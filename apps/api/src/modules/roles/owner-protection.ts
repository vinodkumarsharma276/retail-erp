/**
 * Who may manage whom, and who may hand out what.
 *
 *  - Only an Owner can change an Owner's account or make someone an Owner.
 *  - Owner-level permissions (OWNER_LEVEL_PERMISSIONS) can be handed out only
 *    by an Owner, or by someone who already holds that permission — otherwise
 *    an Admin could give themselves the same powers under another role's name.
 *  - Anyone who is not an Owner can give or take away, and change the details
 *    of, only shops they have themselves.
 *  - A business always keeps at least one active Owner.
 *
 * "Owner" means holding the tenant's `owner` role now, read from the database:
 * the role in the token and the legacy `users.role` label can both be stale.
 */
import type { Prisma } from '@prisma/client';
import { OWNER_LEVEL_PERMISSIONS, OWNER_ROLE_CODE } from '@retailerp/shared-types';
import { prisma } from '../../config/database.js';
import { tenantContext } from '../../config/tenant-context.js';

/** A refusal the caller should see, with the HTTP status to send. */
export class AccountRuleError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 403) {
    super(message);
  }
}

/** The status a refused account or role change is sent with. */
export const ruleStatus = (error: unknown, fallback: number) =>
  error instanceof AccountRuleError ? error.status : fallback;

const OWNER_LEVEL = new Set(OWNER_LEVEL_PERMISSIONS);
const ownerLevelOnly = { permission: { key: { in: OWNER_LEVEL_PERMISSIONS } } };

export const standingSelect = {
  isActive: true,
  userShops: { select: { shopId: true } },
  customRole: {
    select: {
      code: true,
      isActive: true,
      rolePermissions: { where: ownerLevelOnly, select: { permission: { select: { key: true } } } },
    },
  },
  permissionOverrides: { where: ownerLevelOnly, select: { effect: true, permission: { select: { key: true } } } },
} satisfies Prisma.UserSelect;

type StandingRow = Prisma.UserGetPayload<{ select: typeof standingSelect }>;

/** What matters about a person when deciding who may manage whom. */
export interface Standing {
  isOwner: boolean;
  isActive: boolean;
  /** Owner-level permissions their role gives, before individual exceptions. */
  ownerLevelFromRole: string[];
  /** Owner-level permissions they end up with. */
  ownerLevel: Set<string>;
  shopIds: Set<string>;
}

export const isOwnerRole = (role: { code: string } | null | undefined) => role?.code === OWNER_ROLE_CODE;

export function standingOf(row: StandingRow): Standing {
  const ownerLevelFromRole = row.customRole?.isActive ? row.customRole.rolePermissions.map((rp) => rp.permission.key) : [];
  const ownerLevel = new Set(ownerLevelFromRole);
  for (const o of row.permissionOverrides) if (o.effect === 'grant') ownerLevel.add(o.permission.key);
  for (const o of row.permissionOverrides) if (o.effect === 'deny') ownerLevel.delete(o.permission.key);
  return {
    isOwner: isOwnerRole(row.customRole),
    isActive: row.isActive,
    ownerLevelFromRole,
    ownerLevel,
    shopIds: new Set(row.userShops.map((s) => s.shopId)),
  };
}

export async function loadStanding(userId: string): Promise<Standing> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: standingSelect });
  if (!row) throw new AccountRuleError('User not found', 404);
  return standingOf(row);
}

export const canManage = (actor: Standing, target: Standing) => actor.isOwner || !target.isOwner;

export const canHandOut = (actor: Standing, keys: Iterable<string>) =>
  actor.isOwner || [...keys].every((k) => !OWNER_LEVEL.has(k) || actor.ownerLevel.has(k));

export const hasShop = (actor: Standing, shopId: string) => actor.isOwner || actor.shopIds.has(shopId);

/** Knowing someone's password is having everything they have, shops included. */
export const canSetPassword = (actor: Standing, target: Standing) =>
  canManage(actor, target) &&
  canHandOut(actor, target.ownerLevel) &&
  [...target.shopIds].every((id) => hasShop(actor, id));

/**
 * Refuses moving someone from the shops in `had` to those in `wanted` unless
 * every shop added is an active one of this business, and the caller has each
 * shop being added or taken away. Shops that stay are not checked.
 */
export async function requireShopChange(db: Prisma.TransactionClient, actor: Standing, had: string[], wanted: string[]) {
  const added = wanted.filter((id) => !had.includes(id));
  if (added.length && (await db.shop.count({ where: { id: { in: added }, isActive: true } })) !== added.length) {
    throw new AccountRuleError('Choose active shops of this business', 400);
  }
  const removed = had.filter((id) => !wanted.includes(id));
  if ([...added, ...removed].some((id) => !hasShop(actor, id))) {
    throw new AccountRuleError('Only an Owner can give or take away a shop you do not have yourself');
  }
}

export const canAssignRole = (actor: Standing, role: { code: string }, keys: Iterable<string>) =>
  actor.isOwner || (!isOwnerRole(role) && canHandOut(actor, keys));

const LABELS = ['owner', 'admin', 'accountant', 'others', 'employee'] as const;

/**
 * The legacy `users.role` label to go with a role: the role's own name for a
 * system role, plain staff for a custom one, so that no old name lingers.
 */
export const labelFor = (role: { code: string } | null | undefined) =>
  LABELS.find((label) => label === role?.code) ?? 'others';

/** Loads both people and refuses unless `actorId` may change `userId`'s account. */
export async function requireManageable(actorId: string, userId: string) {
  const [actor, target] = await Promise.all([loadStanding(actorId), loadStanding(userId)]);
  if (!canManage(actor, target)) throw new AccountRuleError("Only an Owner can change an Owner's account");
  return { actor, target };
}

export function requireHandOut(actor: Standing, keys: Iterable<string>) {
  const refused = [...keys].filter((k) => !canHandOut(actor, [k]));
  if (refused.length) {
    throw new AccountRuleError(`Only an Owner can give access you do not have yourself: ${refused.join(', ')}`);
  }
}

export function requireAssignable(actor: Standing, role: { code: string }, keys: Iterable<string>) {
  if (isOwnerRole(role) && !actor.isOwner) throw new AccountRuleError('Only an Owner can make someone an Owner');
  requireHandOut(actor, keys);
}

/** Active Owners in this tenant, optionally leaving one person out. */
export const countActiveOwners = (db: Prisma.TransactionClient, exceptUserId?: string) =>
  db.user.count({
    where: {
      isActive: true,
      customRole: { code: OWNER_ROLE_CODE },
      ...(exceptUserId ? { id: { not: exceptUserId } } : {}),
    },
  });

/**
 * Runs a change that stops `userId` being an active Owner, refusing it for the
 * last one. The Owner role's row is locked first, so two Owners removing each
 * other at the same moment are handled one after the other.
 */
export function removingAnOwner<T>(userId: string, change: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const tenantId = tenantContext.currentTenantId();
  if (!tenantId) throw new Error('No tenant in context');
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM roles WHERE tenant_id = ${tenantId} AND code = ${OWNER_ROLE_CODE} FOR UPDATE`;
    if ((await countActiveOwners(tx, userId)) === 0) {
      throw new AccountRuleError('This is the only active Owner. Make someone else an Owner first.', 409);
    }
    return change(tx);
  });
}
