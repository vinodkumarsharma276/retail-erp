import { describe, expect, it } from 'vitest';
import { placeCategory, type CategoryLike } from '../../src/modules/purchases/category-placement.js';

/** A shop's tree, close to the real one: families with sub-types under them. */
const tree: CategoryLike[] = [
  { id: 'ref', name: 'Refrigerator', label: 'Refrigerator', parentId: null, isLeaf: false },
  { id: 'ref-sd', name: 'Single Door', label: 'Refrigerator > Single Door', parentId: 'ref', isLeaf: true },
  { id: 'ref-dd', name: 'Double Door', label: 'Refrigerator > Double Door', parentId: 'ref', isLeaf: true },
  { id: 'sa', name: 'Small Appliances', label: 'Small Appliances', parentId: null, isLeaf: false },
  { id: 'sa-iron', name: 'Iron', label: 'Small Appliances > Iron', parentId: 'sa', isLeaf: true },
  { id: 'sa-mg', name: 'Mixer Grinder', label: 'Small Appliances > Mixer Grinder', parentId: 'sa', isLeaf: true },
  { id: 'cooler', name: 'Air Cooler', label: 'Air Cooler', parentId: null, isLeaf: true },
  { id: 'laptop', name: 'Laptop', label: 'Laptop', parentId: null, isLeaf: true },
  { id: 'tv', name: 'TV', label: 'TV', parentId: null, isLeaf: false },
  { id: 'tv-led', name: 'LED TV', label: 'TV > LED TV', parentId: 'tv', isLeaf: true },
];

const place = (name: string, parent?: string | null) => placeCategory({ name, parent }, tree);

/** W — A proposal the shop already has. */
describe('W. Already on the list', () => {
  it('W1 the same name is that category', () => {
    expect(place('Air Cooler')).toEqual({ kind: 'existing', category: tree[6] });
  });

  it('W2 a name from inside the tree is that category, not a new family', () => {
    expect(place('Iron')).toMatchObject({ kind: 'existing', category: { id: 'sa-iron' } });
    expect(place('Single Door')).toMatchObject({ kind: 'existing', category: { id: 'ref-sd' } });
  });

  it('W3 a whole path is that category', () => {
    expect(place('Small Appliances > Mixer Grinder')).toMatchObject({ kind: 'existing', category: { id: 'sa-mg' } });
  });

  it('W4 a category named with words around it is still that category', () => {
    // The mistake this prevents: one product type split across two categories.
    expect(place('Juicer Mixer Grinder')).toMatchObject({ kind: 'existing', category: { id: 'sa-mg' } });
    expect(place('Desert Air Cooler')).toMatchObject({ kind: 'existing', category: { id: 'cooler' } });
    expect(place('Evaporative Air Cooler')).toMatchObject({ kind: 'existing', category: { id: 'cooler' } });
    expect(place('Gaming Laptop')).toMatchObject({ kind: 'existing', category: { id: 'laptop' } });
    expect(place('Dry Iron')).toMatchObject({ kind: 'existing', category: { id: 'sa-iron' } });
  });

  it('W5 matches whole words only, so an ironing board is not an iron', () => {
    expect(place('Ironing Board')).toMatchObject({ kind: 'create', parent: null });
  });
});

/** X — A genuinely new type, filed under the family it belongs to. */
describe('X. Where a new type goes', () => {
  it('X1 a path puts the new name under the family it names', () => {
    expect(place('Refrigerator > Deep Freezer')).toMatchObject({
      kind: 'create',
      name: 'Deep Freezer',
      parent: { id: 'ref' },
      placedUnder: 'path',
    });
  });

  it('X2 the parent the classifier named is used, even deep in the tree', () => {
    expect(place('Deep Freezer', 'Refrigerator')).toMatchObject({
      kind: 'create',
      name: 'Deep Freezer',
      parent: { id: 'ref' },
      placedUnder: 'named-parent',
    });
    expect(place('Steam Press', 'Small Appliances > Iron')).toMatchObject({
      kind: 'create',
      parent: { id: 'sa-iron' },
      placedUnder: 'named-parent',
    });
  });

  it('X3 a parent named by its plain name works at any depth', () => {
    expect(place('Sound Bar', 'TV')).toMatchObject({ kind: 'create', parent: { id: 'tv' } });
  });

  it('X4 a new family only when nothing on the list holds it', () => {
    expect(place('Scissors')).toMatchObject({ kind: 'create', name: 'Scissors', parent: null, placedUnder: 'top-level' });
    expect(place('Deep Freezer')).toMatchObject({ kind: 'create', parent: null, placedUnder: 'top-level' });
  });

  it('X5 a parent that does not exist is ignored rather than invented', () => {
    expect(place('Deep Freezer', 'Cold Storage')).toMatchObject({ kind: 'create', parent: null });
  });

  it('X6 never files a category under one of the same name', () => {
    expect(place('Laptop > Laptop')).toMatchObject({ kind: 'existing', category: { id: 'laptop' } });
  });

  it('X7 names it in title case, however the model wrote it', () => {
    expect(place('refrigerator > DEEP freezer')).toMatchObject({ kind: 'create', name: 'Deep Freezer' });
  });

  it('X8 nothing proposed, nothing placed', () => {
    expect(place('')).toBeNull();
    expect(place('   ')).toBeNull();
  });
});

/** Y — The shop that has nothing yet. */
describe('Y. An empty tree', () => {
  it('Y1 every proposal starts a family', () => {
    expect(placeCategory({ name: 'Refrigerator > Deep Freezer' }, [])).toMatchObject({
      kind: 'create',
      name: 'Deep Freezer',
      parent: null,
      placedUnder: 'top-level',
    });
  });
});
