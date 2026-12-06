import { describe, expect, it } from 'vitest';
import { aliasesFor, canonicalCategoryName, sameCategoryName } from '@retailerp/shared-utils';
import { placeCategory, type CategoryLike } from '../../src/modules/purchases/category-placement.js';

/**
 * Product types that are the same thing under another name.
 *
 * Every case here is one the shop actually hit. "Almirah" was proposed and
 * created beside the "Wardrobe" it already had, because no rule compared the
 * two: the name is not repeated, and neither contains the other. These tests
 * pin the synonym layer that closes that, and — just as important — pin the
 * near-misses it must NOT fold together.
 */

/** The shop's taxonomy, trimmed to what these cases touch. */
const CATEGORIES: CategoryLike[] = [
  { id: 'furniture', name: 'Furniture', label: 'Furniture', parentId: null },
  { id: 'wardrobe', name: 'Wardrobe', label: 'Furniture > Wardrobe', parentId: 'furniture', isLeaf: true },
  { id: 'fridge', name: 'Refrigerator', label: 'Refrigerator', parentId: null },
  { id: 'double', name: 'Double Door', label: 'Refrigerator > Double Door', parentId: 'fridge', isLeaf: true },
  { id: 'small', name: 'Small Appliances', label: 'Small Appliances', parentId: null },
  { id: 'mixer', name: 'Mixer Grinder', label: 'Small Appliances > Mixer Grinder', parentId: 'small', isLeaf: true },
  { id: 'iron', name: 'Iron', label: 'Small Appliances > Iron', parentId: 'small', isLeaf: true },
  { id: 'cooler', name: 'Air Cooler', label: 'Air Cooler', parentId: null, isLeaf: true },
  { id: 'sewing', name: 'Sewing Machine', label: 'Sewing Machine', parentId: null, isLeaf: true },
  { id: 'laptop', name: 'Laptop', label: 'Laptop', parentId: null, isLeaf: true },
];

const place = (name: string, parent?: string | null) => placeCategory({ name, parent }, CATEGORIES);

describe('one name per product type', () => {
  it('folds the synonyms onto one name', () => {
    expect(canonicalCategoryName('Almirah')).toBe(canonicalCategoryName('Wardrobe'));
    expect(canonicalCategoryName('Fridge')).toBe(canonicalCategoryName('Refrigerator'));
    expect(canonicalCategoryName('Mixie')).toBe(canonicalCategoryName('Mixer Grinder'));
    expect(canonicalCategoryName('Silai Machine')).toBe(canonicalCategoryName('Sewing Machine'));
  });

  it('ignores case, spacing and punctuation', () => {
    expect(sameCategoryName('  STEEL  ALMIRAH ', 'Wardrobe')).toBe(true);
    expect(sameCategoryName('home theater', 'Home Theatre')).toBe(true);
  });

  it('leaves a name it does not know alone, rather than blank', () => {
    expect(canonicalCategoryName('Pressure Cooker')).toBe('pressure cooker');
    expect(canonicalCategoryName('')).toBe('');
    expect(canonicalCategoryName(null)).toBe('');
  });

  it('never claims two different products are the same', () => {
    expect(sameCategoryName('Microwave Oven', 'OTG')).toBe(false);
    expect(sameCategoryName('Earbuds', 'Earphones')).toBe(false);
    expect(sameCategoryName('Geyser', 'Immersion Rod')).toBe(false);
    expect(sameCategoryName('Water Purifier', 'Water Dispenser')).toBe(false);
    expect(sameCategoryName('Gas Stove', 'Cooktop')).toBe(false);
  });

  it('lists a type’s other names for the prompt, without repeating its own', () => {
    expect(aliasesFor('Wardrobe')).toContain('Almirah');
    expect(aliasesFor('Almirah')).not.toContain('Almirah');
    expect(aliasesFor('Pressure Cooker')).toEqual([]);
  });
});

describe('placing a proposal against the shop’s own categories', () => {
  it('reuses the wardrobe instead of adding an almirah beside it', () => {
    // The case that created the duplicate.
    expect(place('Almirah')).toEqual({ kind: 'existing', category: CATEGORIES[1] });
  });

  it('matches whichever of the two names the shop happens to use', () => {
    const shopUsesAlmirah: CategoryLike[] = [
      { id: 'almirah', name: 'Almirah', label: 'Almirah', parentId: null, isLeaf: true },
    ];
    expect(placeCategory({ name: 'Wardrobe' }, shopUsesAlmirah)).toEqual({
      kind: 'existing',
      category: shopUsesAlmirah[0],
    });
  });

  it('reuses the category when the synonym carries extra words', () => {
    expect(place('Steel Almirah')).toMatchObject({ kind: 'existing', category: { id: 'wardrobe' } });
    expect(place('Juicer Mixer Grinder')).toMatchObject({ kind: 'existing', category: { id: 'mixer' } });
    expect(place('Desert Air Cooler')).toMatchObject({ kind: 'existing', category: { id: 'cooler' } });
    expect(place('Gaming Laptop')).toMatchObject({ kind: 'existing', category: { id: 'laptop' } });
  });

  it('reuses the refrigerator for a fridge', () => {
    expect(place('Fridge')).toMatchObject({ kind: 'existing', category: { id: 'fridge' } });
  });

  it('still proposes a genuinely new type, under the parent it was given', () => {
    expect(place('Deep Freezer', 'Refrigerator')).toEqual({
      kind: 'create',
      name: 'Deep Freezer',
      parent: CATEGORIES[2],
      placedUnder: 'named-parent',
    });
  });

  it('still proposes a new family when nothing holds it', () => {
    expect(place('Pressure Cooker')).toMatchObject({ kind: 'create', parent: null, placedUnder: 'top-level' });
  });

  it('does not fold a near-miss into an existing type', () => {
    // An OTG is not a microwave and must still reach the approval list.
    expect(place('OTG')).toMatchObject({ kind: 'create' });
    // "Ironing Board" must not be captured by "Iron".
    expect(place('Ironing Board')).toMatchObject({ kind: 'create' });
  });

  it('keeps an acronym in capitals when it proposes one', () => {
    expect(place('OTG')).toMatchObject({ name: 'OTG' });
    expect(place('pressure cooker')).toMatchObject({ name: 'Pressure Cooker' });
  });

  it('prefers the deeper category when a name sits at two levels', () => {
    const both: CategoryLike[] = [
      { id: 'top', name: 'Iron', label: 'Iron', parentId: null },
      { id: 'leaf', name: 'Iron', label: 'Small Appliances > Iron', parentId: 'small', isLeaf: true },
    ];
    expect(placeCategory({ name: 'Steam Iron' }, both)).toMatchObject({
      kind: 'existing',
      category: { id: 'leaf' },
    });
  });
});
