/**
 * One-off repair: fold duplicate product categories into one.
 *
 * Importing purchase registers added a category per unfamiliar product name,
 * so the same product ended up filed under several: three air coolers, two
 * laptops, a chest freezer beside a deep freezer, an almirah beside the
 * wardrobe it already had. Left alone, stock of one kind would sit in several
 * places and no report would add up.
 *
 * Re-parenting goes through `categoriesService.update`, which is what keeps
 * `level`, `path` and the parent's `isLeaf` in step — this script never writes
 * those itself.
 *
 * Safe to re-run: every step checks the current state first, so a second run
 * reports that there is nothing left to do.
 *
 * Dry run (prints the plan, writes nothing):
 *   npx tsx prisma/seed/merge-duplicate-categories.ts [tenant-slug]
 * Apply:
 *   npx tsx prisma/seed/merge-duplicate-categories.ts [tenant-slug] --apply
 *
 * The tenant defaults to "vn".
 */
import { PrismaClient } from '@prisma/client';
import { prisma } from '../../src/config/database.js';
import { tenantContext } from '../../src/config/tenant-context.js';
import { categoriesService } from '../../src/modules/categories/categories.service.js';

const APPLY = process.argv.includes('--apply');
/** Which tenant to repair; every tenant that imported sheets drifted the same way. */
const TENANT_SLUG = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'vn';

/**
 * `keep` survives; everything in `absorb` is folded into it and removed.
 * When `keep` does not exist yet, the first absorbed category is renamed to
 * it, so the id — and anything already pointing at it — is preserved.
 * `parent` moves the survivor under an existing category; null leaves it.
 */
interface Merge {
  keep: string;
  absorb: string[];
  parent?: string | null;
  why: string;
}

const MERGES: Merge[] = [
  {
    keep: 'Air Cooler',
    absorb: ['Desert Air Cooler', 'Evaporative Air Cooler'],
    why: 'Every air cooler is evaporative, and "desert" is a size of cooler rather than a different product.',
  },
  {
    keep: 'Deep Freezer',
    absorb: ['Commercial Electrical Chest Freezer'],
    parent: 'Refrigerator',
    why: 'A commercial chest freezer is a deep freezer with a lid on top; both belong with refrigeration.',
  },
  {
    keep: 'Laptop',
    absorb: ['Gaming Laptop'],
    why: 'Gaming is a specification, not a separate kind of laptop.',
  },
  {
    keep: 'Cooktop',
    absorb: ['Induction Cooktop', 'Infrared Cooktop'],
    why: 'Induction and infrared are how a cooktop heats; some units do both, and two categories force a wrong choice.',
  },
  {
    keep: 'Water Dispenser',
    absorb: ['Water Cooler'],
    why: 'Sold as one product — a dispenser that also cools.',
  },
  {
    keep: 'Water Jug',
    absorb: ['20 L Plastic Water Jug'],
    why: 'The same jug, named twice.',
  },
  {
    keep: 'Wardrobe',
    absorb: ['Almirah'],
    why: 'An almirah is the wardrobe already filed under Furniture.',
  },
];

const slugify = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200);

interface Step {
  text: string;
  run: () => Promise<void>;
}

async function main() {
  // The raw client reads across tenants, to find the one being repaired.
  const bare = new PrismaClient();
  const tenant = await bare.tenant.findFirst({ where: { slug: TENANT_SLUG }, select: { id: true, name: true } });
  await bare.$disconnect();
  if (!tenant) throw new Error(`No tenant with slug "${TENANT_SLUG}".`);

  console.log(`${APPLY ? 'Merging' : 'Dry run'} — ${tenant.name}\n`);

  await tenantContext.runAs(tenant.id, async () => {
    const steps: Step[] = [];
    const notes: string[] = [];

    const all = await prisma.productCategory.findMany({
      select: { id: true, name: true, parentId: true, isLeaf: true, hsnCode: true },
    });
    const byName = new Map(all.map((c) => [c.name.toLowerCase(), c]));
    const childCount = (id: string) => all.filter((c) => c.parentId === id).length;

    for (const merge of MERGES) {
      const absorbed = merge.absorb
        .map((name) => byName.get(name.toLowerCase()))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));
      let keeper = byName.get(merge.keep.toLowerCase());

      if (!keeper && absorbed.length === 0) {
        notes.push(`${merge.keep}: nothing to do — neither it nor its duplicates are present.`);
        continue;
      }

      // No survivor yet: rename the first duplicate instead of making a new
      // row, so whatever already points at it keeps pointing somewhere real.
      if (!keeper) {
        const promoted = absorbed.shift()!;
        const name = merge.keep;
        steps.push({
          text: `Rename "${promoted.name}" to "${name}"`,
          run: async () => {
            await categoriesService.update(promoted.id, { name, slug: slugify(name) });
          },
        });
        keeper = { ...promoted, name };
      }

      const target = keeper;
      const losers = absorbed.filter((c) => c.id !== target.id);

      for (const loser of losers) {
        if (childCount(loser.id) > 0) {
          notes.push(`SKIPPED "${loser.name}": it has subcategories; move them first.`);
          continue;
        }
        steps.push({
          text: `Fold "${loser.name}" into "${target.name}"`,
          run: async () => {
            await prisma.$transaction(async (tx) => {
              await tx.product.updateMany({ where: { categoryId: loser.id }, data: { categoryId: target.id } });
              await tx.importItemClassification.updateMany({
                where: { categoryId: loser.id },
                data: { categoryId: target.id },
              });

              // distributor_categories is unique on (distributor, category):
              // a supplier already linked to the survivor would clash, so
              // those rows go rather than move.
              const links = await tx.distributorCategory.findMany({
                where: { categoryId: loser.id },
                select: { id: true, distributorId: true },
              });
              for (const link of links) {
                const exists = await tx.distributorCategory.findFirst({
                  where: { distributorId: link.distributorId, categoryId: target.id },
                  select: { id: true },
                });
                if (exists) await tx.distributorCategory.delete({ where: { id: link.id } });
                else await tx.distributorCategory.update({ where: { id: link.id }, data: { categoryId: target.id } });
              }

              await tx.categoryAttribute.deleteMany({ where: { categoryId: loser.id } });
              await tx.productCategory.delete({ where: { id: loser.id } });
            });
          },
        });
      }

      if (merge.parent !== undefined && merge.parent !== null) {
        const parent = byName.get(merge.parent.toLowerCase());
        if (!parent) {
          notes.push(`"${merge.parent}" not found, so "${target.name}" was left where it is.`);
        } else if (target.parentId !== parent.id) {
          steps.push({
            text: `Move "${target.name}" under "${parent.name}"`,
            run: async () => {
              await categoriesService.update(target.id, { parentId: parent.id, isLeaf: true });
            },
          });
        }
      }
    }

    // A family with no members: nothing can be filed under it, and its HSN
    // code is the literal text "HSN345" rather than a number.
    const chimney = byName.get('chimney');
    if (chimney && (!chimney.isLeaf || (chimney.hsnCode && !/^\d{4,8}$/.test(chimney.hsnCode)))) {
      if (childCount(chimney.id) === 0) {
        steps.push({
          text: `Fix "Chimney": make it hold products, clear its invalid HSN "${chimney.hsnCode}"`,
          run: async () => {
            await categoriesService.update(chimney.id, { isLeaf: true, hsnCode: null });
          },
        });
      }
    }

    if (steps.length === 0) {
      console.log('Nothing to change.');
    }
    for (const [i, step] of steps.entries()) {
      console.log(`${String(i + 1).padStart(2)}. ${step.text}`);
      if (APPLY) await step.run();
    }
    for (const note of notes) console.log(`    note: ${note}`);

    console.log(
      APPLY
        ? `\nDone — ${steps.length} change${steps.length === 1 ? '' : 's'} applied.`
        : `\n${steps.length} change${steps.length === 1 ? '' : 's'} planned. Re-run with --apply to make them.`,
    );
  });

  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
