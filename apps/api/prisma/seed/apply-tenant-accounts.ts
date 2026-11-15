/**
 * Create/update a tenant's people, roles and shops from a JSON file kept
 * OUTSIDE the repository (it names real staff). Dry run unless --apply.
 *
 *   cd apps/api
 *   npx tsx prisma/seed/apply-tenant-accounts.ts --config %USERPROFILE%\.retailerp\accounts\vn-accounts.json
 *   npx tsx prisma/seed/apply-tenant-accounts.ts --config <file> --apply
 *
 * Options:
 *   --apply                write the changes (default: show them, change nothing)
 *   --reset-passwords      new passwords for existing listed users as well
 *   --deactivate-unlisted  switch off every other user of the tenant (hosted copy only)
 *   --passwords-out <csv>  where to write new passwords (default: next to the config file)
 *
 * Uses DATABASE_URL (apps/api/.env by default). New passwords are written only
 * to the CSV, never printed or stored in the repository. Running API servers
 * pick up permission changes within a minute.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { accountsPlanSchema, applyTenantAccounts } from './tenant-accounts';

// Seed scripts run as CommonJS under tsx.
const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

function insideRepo(file: string) {
  const rel = path.relative(repoRoot, path.resolve(file));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

(async () => {
  const configPath = arg('--config');
  if (!configPath) throw new Error('Pass --config <accounts.json>.');
  if (insideRepo(configPath)) throw new Error('Keep the accounts file outside the repository (it names real staff).');
  const plan = accountsPlanSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
  const apply = flag('--apply');

  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
  const passwordsOut =
    arg('--passwords-out') ?? path.join(path.dirname(path.resolve(configPath)), `${plan.tenant}-passwords-${stamp}.csv`);
  if (insideRepo(passwordsOut)) throw new Error('Passwords must be written outside the repository.');
  if (apply && existsSync(passwordsOut)) throw new Error(`${passwordsOut} exists; refusing to overwrite.`);

  const db = new PrismaClient();
  try {
    const target = new URL(process.env.DATABASE_URL ?? '').pathname.slice(1);
    console.log(`${apply ? 'APPLYING to' : 'Dry run against'} database "${target}", tenant "${plan.tenant}".`);
    const report = await applyTenantAccounts(db, plan, {
      dryRun: !apply,
      resetPasswords: flag('--reset-passwords'),
      deactivateUnlisted: flag('--deactivate-unlisted'),
    });

    for (const r of report.roleChanges) {
      console.log(`role ${r.role}${r.created ? ' (new)' : ''}: +[${r.added.join(', ')}] -[${r.removed.join(', ')}]`);
    }
    console.log(`users created (${report.created.length}): ${report.created.join(', ') || '-'}`);
    console.log(`users updated (${report.updated.length}): ${report.updated.join(', ') || '-'}`);
    console.log(`users switched off (${report.deactivated.length}): ${report.deactivated.join(', ') || '-'}`);
    console.log(`new passwords: ${report.passwords.length}`);

    if (apply && report.passwords.length > 0) {
      mkdirSync(path.dirname(passwordsOut), { recursive: true });
      const rows = report.passwords.map((p) => [p.fullName, p.username, p.password].map((v) => `"${v.replace(/"/g, '""')}"`).join(','));
      writeFileSync(passwordsOut, ['"Name","Username","Password"', ...rows].join('\r\n') + '\r\n', { mode: 0o600 });
      console.log(`Passwords written to ${passwordsOut} — hand them out privately, then delete the file.`);
    }
    if (!apply) console.log('Nothing was changed. Re-run with --apply to write.');
  } finally {
    await db.$disconnect();
  }
})().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
