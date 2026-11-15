import { describe, expect, it } from 'vitest';
import { hsnConflict, hsnHeading, type CategoryNode } from '../../src/modules/purchases/item-classifier.js';

const node = (id: string, name: string, hsnCode: string | null, parentId: string | null = null, label = name): CategoryNode => ({
  id,
  name,
  parentId,
  isLeaf: true,
  label,
  hsnCode,
  attributes: [],
});

// Shaped like the main tenant's tree: HSN codes filled in for some families only.
const categories: CategoryNode[] = [
  node('ref', 'Refrigerator', '8418'),
  node('df', 'Deep Freezer', null, 'ref', 'Refrigerator > Deep Freezer'),
  node('ht', 'Home Theatre', null),
  node('mob', 'Mobile', '8517'),
  node('acc', 'Accessories', null, 'mob', 'Mobile > Accessories'),
  node('sp', 'Smartphone', '8517', 'mob', 'Mobile > Smartphone'),
  node('bat', 'Battery', '8507'),
  node('invbat', 'Inverter Battery', '8507', 'bat', 'Battery > Inverter Battery'),
  node('chimney', 'Chimney', 'HSN345'),
];

describe('hsnHeading', () => {
  it('takes the four-digit heading and ignores codes that are not numeric', () => {
    expect(hsnHeading('84183010')).toBe('8418');
    expect(hsnHeading(' 8418 30 10 ')).toBe('8418');
    expect(hsnHeading('HSN345')).toBeNull();
    expect(hsnHeading('841')).toBeNull();
    expect(hsnHeading(undefined)).toBeNull();
  });
});

describe('hsnConflict', () => {
  it('flags a freezer filed as a home theatre, naming the family that owns the heading', () => {
    expect(hsnConflict(categories[2], '84183010', categories)).toBe(
      "The supplier's HSN 8418 is for Refrigerator, not Home Theatre.",
    );
  });

  it('accepts a sub-category without its own HSN under a parent that has it', () => {
    expect(hsnConflict(categories[1], '84183010', categories)).toBeNull();
    expect(hsnConflict(categories[4], '85176290', categories)).toBeNull();
  });

  it("flags a category whose own heading differs when nobody owns the item's", () => {
    expect(hsnConflict(categories[7], '85044010', categories)).toBe(
      "The supplier's HSN 8504 does not match Battery > Inverter Battery (HSN 8507).",
    );
  });

  it('has no opinion without a usable item HSN, or when neither side claims the heading', () => {
    expect(hsnConflict(categories[2], undefined, categories)).toBeNull();
    expect(hsnConflict(categories[2], '85182200', categories)).toBeNull();
    expect(hsnConflict(categories[8], '84146000', categories)).toBeNull();
    expect(hsnConflict(null, '84183010', categories)).toBeNull();
  });
});
