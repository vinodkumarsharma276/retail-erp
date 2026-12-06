/**
 * Read-only check: run the synonym layer over the categories a tenant has.
 *
 * Reports two things — any two categories that now read as the same product
 * type (duplicates the name-matching rules could not see), and how a set of
 * names a supplier might use would be placed. Writes nothing.
 *
 *   npx tsx prisma/seed/check-category-synonyms.ts [tenant-slug]
 */
import { PrismaClient } from '@prisma/client';
import { canonicalCategoryName } from '@retailerp/shared-utils';
import { placeCategory, type CategoryLike } from '../../src/modules/purchases/category-placement.js';

const SLUG = process.argv[2] ?? 'vn';

/** Wording a supplier or the classifier might use for something already on file. */
const PROBES = [
  'Almirah', 'Steel Almirah', 'Cupboard', 'Fridge', 'Mixie', 'Juicer Mixer Grinder',
  'Silai Machine', 'Water Heater', 'Kitchen Chimney', 'Induction', 'Hot Plate',
  'Desert Cooler', 'Chest Freezer', 'Gaming Laptop', 'Television', 'Ceiling Fan',
  'Steam Iron', 'Tower Speaker', 'TWS', 'Stabilizer', 'Mobile Phone', 'RO Purifier',
  // Genuinely new types: these should still be offered for approval.
  'Pressure Cooker', 'OTG', 'Air Fryer',
];

async function main() {
  const prisma = new PrismaClient();
  try {
    const tenant = await prisma.tenant.findFirst({ where: { slug: SLUG }, select: { id: true, name: true } });
    if (!tenant) throw new Error(`No tenant with slug "${SLUG}".`);

    const rows = await prisma.productCategory.findMany({
      where: { tenantId: tenant.id, isActive: true },
      select: { id: true, name: true, parentId: true, isLeaf: true, path: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const labelOf = (r: (typeof rows)[number]): string => {
      const parts = [r.name];
      let parentId = r.parentId;
      for (let depth = 0; parentId && depth < 10; depth += 1) {
        const parent = byId.get(parentId);
        if (!parent) break;
        parts.unshift(parent.name);
        parentId = parent.parentId;
      }
      return parts.join(' > ');
    };
    const categories: CategoryLike[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      label: labelOf(r),
      parentId: r.parentId,
      isLeaf: r.isLeaf,
    }));

    console.log(`${tenant.name}: ${categories.length} categories\n`);

    console.log('--- categories that now read as the same product type ---');
    const groups = new Map<string, CategoryLike[]>();
    for (const category of categories) {
      const key = canonicalCategoryName(category.name);
      groups.set(key, [...(groups.get(key) ?? []), category]);
    }
    const clashes = [...groups.values()].filter((g) => g.length > 1);
    if (clashes.length === 0) console.log('  none');
    for (const group of clashes) {
      console.log(`  ${group.map((c) => c.label).join('   ==   ')}`);
    }

    console.log('\n--- how a supplier’s wording would be placed ---');
    for (const probe of PROBES) {
      const placed = placeCategory({ name: probe }, categories);
      if (!placed) continue;
      console.log(
        placed.kind === 'existing'
          ? `  reuse   ${probe.padEnd(22)} -> ${placed.category.label}`
          : `  PROPOSE ${probe.padEnd(22)} -> new ${placed.name}${placed.parent ? ' under ' + placed.parent.label : ' (top level)'}`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
