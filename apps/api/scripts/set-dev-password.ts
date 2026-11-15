/**
 * DEV ONLY — set seeded tenant users' and platform admins' passwords to `1234`.
 * Local convenience for the seeded database. Never run against production.
 *
 * Only accounts still on a seed default password (`RetailERP@2026`,
 * `PlatformAdmin@2026`) are changed, so real staff accounts with their own
 * passwords are left alone. `--all` changes every account (old behaviour).
 */
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const NEW_PASSWORD = '1234';
const SEED_DEFAULTS = ['RetailERP@2026', 'PlatformAdmin@2026'];
const prisma = new PrismaClient();

async function onSeedDefault(passwordHash: string): Promise<boolean> {
  for (const candidate of SEED_DEFAULTS) {
    if (await bcrypt.compare(candidate, passwordHash)) return true;
  }
  return false;
}

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  if (!/localhost|127\.0\.0\.1/.test(url)) {
    throw new Error(`Refusing to run: DATABASE_URL is not local (${url.replace(/:[^:@]*@/, ':***@')})`);
  }
  const all = process.argv.includes('--all');
  const passwordHash = await bcrypt.hash(NEW_PASSWORD, 10);

  const users = await prisma.user.findMany({ select: { id: true, passwordHash: true } });
  const userIds: string[] = [];
  for (const u of users) if (all || (await onSeedDefault(u.passwordHash))) userIds.push(u.id);
  const admins = await prisma.platformUser.findMany({ select: { id: true, passwordHash: true } });
  const adminIds: string[] = [];
  for (const a of admins) if (all || (await onSeedDefault(a.passwordHash))) adminIds.push(a.id);

  await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { passwordHash } });
  await prisma.platformUser.updateMany({ where: { id: { in: adminIds } }, data: { passwordHash } });

  // Existing refresh tokens were issued against the old credentials.
  const revoked = await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
  const revokedPlatform = await prisma.platformRefreshToken.deleteMany({ where: { platformUserId: { in: adminIds } } });

  console.log(`Password set to "${NEW_PASSWORD}" for:`);
  console.log(`  tenant users:    ${userIds.length} of ${users.length}${all ? '' : ' (others have their own password; --all to include them)'}`);
  console.log(`  platform admins: ${adminIds.length} of ${admins.length}`);
  console.log(`Revoked refresh tokens: ${revoked.count} tenant, ${revokedPlatform.count} platform`);
}

main()
  .catch((e) => {
    console.error(e.message ?? e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
