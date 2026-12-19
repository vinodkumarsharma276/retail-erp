/**
 * Product types that are the same thing under another name.
 *
 * The classifier is given the shop's own category list and told to reuse it,
 * and a proposal that repeats a name already on the list is caught before it
 * is offered. What neither of those catches is a synonym: nothing in
 * "Almirah" looks like "Wardrobe", so the shop was offered a new category and
 * ended up with both for one product. The same hole lets in Fridge beside
 * Refrigerator, Mixie beside Mixer Grinder, Silai Machine beside Sewing
 * Machine.
 *
 * Matching runs through this list in both directions, so it does not matter
 * which of the two names the shop happens to use: whichever it has is the one
 * that gets reused.
 *
 * Deliberately conservative. A duplicate category is visible and a person can
 * merge it; a wrong synonym silently files two different products in one
 * place and nobody notices. So near-misses are left out on purpose —
 * an OTG is not a microwave, wired earphones are not earbuds, and an
 * immersion rod is not a geyser.
 *
 * Add a line when a real synonym turns up in a supplier's wording.
 */
export const CATEGORY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  Wardrobe: ['Almirah', 'Almira', 'Steel Almirah', 'Cupboard'],
  Refrigerator: ['Fridge', 'Refrigrator', 'Refrigirator'],
  'Deep Freezer': ['Chest Freezer', 'Commercial Chest Freezer', 'Commercial Electrical Chest Freezer', 'Freezer'],
  'Mixer Grinder': ['Mixie', 'Mixy', 'Juicer Mixer Grinder', 'Mixer Juicer Grinder', 'JMG'],
  'Washing Machine': ['Washer', 'Washing M C', 'W M'],
  'Air Cooler': ['Cooler', 'Room Cooler', 'Desert Cooler', 'Desert Air Cooler', 'Evaporative Cooler', 'Evaporative Air Cooler'],
  'Water Purifier': ['RO', 'RO Purifier', 'RO Water Purifier', 'Water Filter'],
  'Water Dispenser': ['Water Cooler'],
  'Microwave Oven': ['Microwave', 'MWO'],
  'Sewing Machine': ['Silai Machine', 'Stitching Machine'],
  Geyser: ['Water Heater', 'Storage Water Heater', 'Instant Water Heater'],
  'Gas Stove': ['Gas Chulha', 'Chulha', 'Gas Burner'],
  Chimney: ['Kitchen Chimney', 'Kitchen Hood', 'Range Hood'],
  Cooktop: ['Induction', 'Induction Cooktop', 'Induction Stove', 'Infrared Cooktop', 'Hot Plate'],
  'Home Theatre': ['Home Theater'],
  Speaker: ['Tower Speaker', 'Multimedia Speaker', 'DJ Speaker', 'Bluetooth Speaker'],
  Earbuds: ['Earbud', 'Ear Buds', 'TWS', 'True Wireless Earbuds'],
  'Voltage Stabilizer': ['Stabilizer', 'Stabiliser', 'Voltage Stabiliser'],
  Inverter: ['Home Inverter', 'Sine Wave Inverter'],
  Laptop: ['Notebook', 'Gaming Laptop'],
  Smartphone: ['Mobile Phone', 'Mobile Handset', 'Handset', 'Cell Phone', 'Android Phone'],
  'Feature Phone': ['Keypad Phone', 'Basic Phone'],
  TV: ['Television', 'Colour TV', 'Color TV', 'CTV'],
  Fan: ['Ceiling Fan', 'Table Fan', 'Pedestal Fan', 'Wall Fan', 'Exhaust Fan'],
  Iron: ['Dry Iron', 'Steam Iron', 'Electric Iron'],
};

/** Lower case, single spaces, letters and digits only. */
function simplify(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Every known variant, simplified, pointing at its canonical simplified name. */
const VARIANT_TO_CANONICAL: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [canonical, variants] of Object.entries(CATEGORY_ALIASES)) {
    const key = simplify(canonical);
    map.set(key, key);
    for (const variant of variants) {
      const v = simplify(variant);
      // A canonical name never gives way to being someone else's variant.
      if (v && !map.has(v)) map.set(v, key);
    }
  }
  return map;
})();

/**
 * One name for a product type, whichever synonym was used.
 *
 * Unknown names come back simplified rather than empty, so this can be used
 * to compare any two category names safely.
 */
export function canonicalCategoryName(name: string | null | undefined): string {
  const simple = simplify(name);
  if (!simple) return '';
  return VARIANT_TO_CANONICAL.get(simple) ?? simple;
}

/** True when two category names are the same product type. */
export function sameCategoryName(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = canonicalCategoryName(a);
  return left !== '' && left === canonicalCategoryName(b);
}

/**
 * Other names a category is known by, for showing the classifier what the
 * shop's own list already covers. Empty when it has none.
 */
export function aliasesFor(name: string | null | undefined): readonly string[] {
  const canonical = canonicalCategoryName(name);
  if (!canonical) return [];
  for (const [head, variants] of Object.entries(CATEGORY_ALIASES)) {
    if (simplify(head) !== canonical) continue;
    // Never offer the category's own name back as one of its other names.
    return variants.filter((variant) => simplify(variant) !== simplify(name));
  }
  return [];
}
