/**
 * Where a proposed category belongs in the tree the shop already has.
 *
 * The classifier sometimes knows what a product is and finds nothing on the
 * list to hold it: a deep freezer, a desert cooler, a gaming laptop. What it
 * proposes then used to be created at the top level, because the code looked
 * its parent up among top-level names only and gave up otherwise — and the
 * web lookup, which answers with a plain product type, never named a parent
 * at all. A shop ended up with "Refrigerator", "Deep Freezer" and
 * "Commercial Electrical Chest Freezer" side by side, and "Air Cooler",
 * "Desert Air Cooler" and "Evaporative Air Cooler" as three families.
 *
 * So a proposal is placed before it is offered:
 *
 *   1. It may already exist, under that name or that whole path — then it is
 *      not a new category at all.
 *   2. It may be the same product under another name — an "Almirah" is the
 *      shop's "Wardrobe", a "Fridge" its "Refrigerator". Nothing in the
 *      spelling says so, so the synonyms are listed in shared-utils and
 *      matched in both directions: whichever of the two names the shop uses
 *      is the one reused.
 *   3. It may say a category the shop has with words around it: a "Juicer
 *      Mixer Grinder" is its "Mixer Grinder", a "Desert Air Cooler" its "Air
 *      Cooler", a "Gaming Laptop" its "Laptop". Reusing what is there beats
 *      adding a near-twin, even as a child of it.
 *   4. It may be a path ("Refrigerator > Deep Freezer"): the longest part of
 *      it that exists is the parent, and the last segment is the new name.
 *   5. It may name its parent — now at any depth, not only a top-level
 *      family, and the web lookup is asked for one too.
 *   6. Only when none of that holds is a new top-level family proposed.
 *
 * Nothing here creates anything: the placement is what the identify screen
 * offers, and a person still ticks it.
 */

import { canonicalCategoryName } from '@retailerp/shared-utils';

export interface CategoryLike {
  id: string;
  name: string;
  /** The whole path, e.g. "Refrigerator > Deep Freezer". */
  label: string;
  parentId: string | null;
  isLeaf?: boolean;
}

export type PlacedUnder = 'path' | 'named-parent' | 'top-level';

export type Placement =
  /** The proposal turned out to be a category the shop already has. */
  | { kind: 'existing'; category: CategoryLike }
  /** A category to create, under this parent (null means a new family). */
  | { kind: 'create'; name: string; parent: CategoryLike | null; placedUnder: PlacedUnder };

/** Lower case, single spaces, no punctuation — for comparing names. */
function simplify(value: string): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** A path reduced the same way, keeping its separators: "a > b". */
function simplifyPath(value: string): string {
  return String(value ?? '')
    .split('>')
    .map((part) => simplify(part))
    .filter(Boolean)
    .join(' > ');
}

/**
 * Short words that are initials, not words — "Otg" on the approval list reads
 * as a mistake rather than a product. Kept as an explicit list because the
 * shape alone cannot tell them apart: a model writing "DEEP freezer" in
 * capitals is shouting, not abbreviating.
 */
const ACRONYMS = new Set([
  'OTG', 'LED', 'OLED', 'QLED', 'LCD', 'TV', 'CCTV', 'DVD', 'AC', 'DC',
  'RO', 'UV', 'UF', 'TDS', 'UPS', 'TWS', 'DJ', 'PC', 'HD', 'LPG', 'USB',
  'SSD', 'HDD', 'RAM', 'BLDC', 'MP3', 'IFB',
]);

function titleCase(value: string): string {
  return value.replace(/\w\S*/g, (word) => {
    const upper = word.toUpperCase();
    if (ACRONYMS.has(upper)) return upper;
    return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
  });
}

function depthOf(category: CategoryLike): number {
  return category.label.split('>').length;
}

interface Lookups {
  byPath: Map<string, CategoryLike>;
  /** By plain name. A leaf wins over a parent of the same name, as before. */
  byName: Map<string, CategoryLike>;
  /** By the one name a product type has once synonyms are folded together. */
  byMeaning: Map<string, CategoryLike>;
  all: CategoryLike[];
}

function lookups(categories: CategoryLike[]): Lookups {
  const byPath = new Map<string, CategoryLike>();
  const byName = new Map<string, CategoryLike>();
  for (const category of categories) byPath.set(simplifyPath(category.label), category);
  const byMeaning = new Map<string, CategoryLike>();
  // Leaves last, so a leaf overwrites a parent that shares its name.
  for (const category of [...categories].sort((a, b) => Number(a.isLeaf ?? false) - Number(b.isLeaf ?? false))) {
    byName.set(simplify(category.name), category);
    byMeaning.set(canonicalCategoryName(category.name), category);
  }
  return { byPath, byName, byMeaning, all: categories };
}

/**
 * The existing category whose name appears, whole, inside the proposed one —
 * longest match winning.
 *
 * This is the rule that stops one product type splitting in two: a "Juicer
 * Mixer Grinder" is the shop's "Mixer Grinder", a "Desert Air Cooler" its
 * "Air Cooler", a "Gaming Laptop" its "Laptop". Reusing the category the shop
 * has is always better than adding a near-twin of it, even as a child.
 */
function existingInsideName(name: string, { all }: Lookups): CategoryLike | null {
  const proposed = simplify(name);
  if (!proposed) return null;
  let best: CategoryLike | null = null;
  let bestLength = 0;
  const meant = canonicalCategoryName(name);
  for (const category of all) {
    // Both sides go through the synonym list as well as their own spelling,
    // so "Steel Almirah" finds a "Wardrobe" the same way "Juicer Mixer
    // Grinder" finds "Mixer Grinder".
    for (const own of new Set([simplify(category.name), canonicalCategoryName(category.name)])) {
      if (!own || own.length <= bestLength) continue;
      // Whole words only, so "Iron" never matches "Ironing Board".
      const whole = new RegExp(`(^| )${own.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`);
      if (!whole.test(proposed) && !whole.test(meant)) continue;
      best = category;
      bestLength = own.length;
    }
  }
  // A deeper category of the same name wins, as the leaf does elsewhere.
  if (best) {
    for (const category of all) {
      if (simplify(category.name) === simplify(best.name) && depthOf(category) > depthOf(best)) best = category;
    }
  }
  return best;
}

/**
 * Place one proposal against the categories that exist.
 *
 * `name` may be a plain name or a whole path; `parent`, when the classifier
 * named one, may sit at any depth.
 */
export function placeCategory(
  proposed: { name: string; parent?: string | null },
  categories: CategoryLike[],
): Placement | null {
  const raw = String(proposed.name ?? '').trim();
  if (!raw) return null;
  const found = lookups(categories);

  // --- 1. It already exists ---------------------------------------------------
  const asPath = found.byPath.get(simplifyPath(raw));
  if (asPath) return { kind: 'existing', category: asPath };
  const segments = raw.split('>').map((part) => part.trim()).filter(Boolean);
  const leafName = segments[segments.length - 1]!;
  const asName = found.byName.get(simplify(leafName));
  if (asName) return { kind: 'existing', category: asName };

  // --- 2. The same product under another name ---------------------------------
  // "Almirah" and "Wardrobe" share no spelling, so only the synonym list can
  // tell they are one product type. Checked before the containment rule below,
  // which has no way of seeing it.
  const sameThing = found.byMeaning.get(canonicalCategoryName(leafName));
  if (sameThing) return { kind: 'existing', category: sameThing };

  // --- 3. It names a category the shop has, with words around it --------------
  const inside = existingInsideName(leafName, found);
  if (inside) return { kind: 'existing', category: inside };

  // --- 4. A path whose first part exists --------------------------------------
  if (segments.length > 1) {
    for (let take = segments.length - 1; take >= 1; take -= 1) {
      const prefix = segments.slice(0, take).join(' > ');
      const parent = found.byPath.get(simplifyPath(prefix)) ?? (take === 1 ? found.byName.get(simplify(segments[0]!)) : undefined);
      if (parent && simplify(parent.name) !== simplify(leafName)) {
        return { kind: 'create', name: titleCase(leafName), parent, placedUnder: 'path' };
      }
    }
  }

  // --- 5. The parent it named, at any depth -----------------------------------
  // This is what the model and the web lookup are asked for, and the reason
  // "Deep Freezer" is offered under Refrigerator instead of beside it. The
  // parent used to be looked for among top-level names only; a name from
  // anywhere in the tree now counts.
  const named = proposed.parent
    ? found.byPath.get(simplifyPath(proposed.parent)) ?? found.byName.get(simplify(proposed.parent))
    : null;
  if (named && simplify(named.name) !== simplify(leafName)) {
    return { kind: 'create', name: titleCase(leafName), parent: named, placedUnder: 'named-parent' };
  }

  // --- 6. A family of its own -------------------------------------------------
  return { kind: 'create', name: titleCase(leafName), parent: null, placedUnder: 'top-level' };
}
