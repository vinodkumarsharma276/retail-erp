import { describe, expect, it } from 'vitest';
import { describeChanges, type UnitSnapshot } from '../../src/modules/products/products.changes.js';

const unit: UnitSnapshot = {
  categoryId: 'mob',
  brand: 'Samsung',
  modelNumber: 'A15',
  serialNumber: null,
  mrp: '18999.00',
  sellingPrice: '17500',
  purchasePrice: '15000.00',
  color: 'Black',
  weightKg: null,
  warrantyMonths: 12,
  barcode: null,
  notes: null,
  distributorId: 'd1',
  status: 'in_stock',
  dynamicAttributes: { imeiNumbers: ['350000000000001'], ram: '8 GB', needsReview: true },
};

const context = {
  categoryNames: new Map([
    ['mob', 'Smartphone'],
    ['tab', 'Tablet'],
  ]),
  attributeLabels: new Map([
    ['imeiNumbers', 'IMEI Numbers'],
    ['ram', 'RAM'],
  ]),
};

const changes = (after: Partial<UnitSnapshot>) => describeChanges(unit, { ...unit, ...after }, context);

/** Z — What an edit writes into a unit's history. */
describe('Z. Product edit history', () => {
  it('Z1 a save that changed nothing writes nothing', () => {
    expect(changes({})).toEqual([]);
    // Prices come back from the database as decimals in another spelling.
    expect(changes({ mrp: 18999, sellingPrice: '17500.00' })).toEqual([]);
  });

  it('Z2 a serial set, corrected and cleared says what it was', () => {
    expect(changes({ serialNumber: 'SN123' })).toEqual(['Serial number: none → SN123']);
    expect(describeChanges({ ...unit, serialNumber: 'SN123' }, { ...unit, serialNumber: 'SN124' }, context))
      .toEqual(['Serial number: SN123 → SN124']);
    expect(describeChanges({ ...unit, serialNumber: 'SN123' }, unit, context)).toEqual(['Serial number: SN123 → none']);
  });

  it('Z3 an IMEI correction is listed by its label', () => {
    expect(changes({ dynamicAttributes: { ...(unit.dynamicAttributes as object), imeiNumbers: ['350000000000002'] } }))
      .toEqual(['IMEI Numbers: 350000000000001 → 350000000000002']);
  });

  it('Z4 bookkeeping keys that are not the category attributes are left out', () => {
    expect(changes({ dynamicAttributes: { ...(unit.dynamicAttributes as object), needsReview: false } })).toEqual([]);
  });

  it('Z5 cost price, supplier and notes are noted without their values', () => {
    const lines = changes({ purchasePrice: '14000', distributorId: 'd2', notes: 'box damaged' });
    expect(lines).toEqual(['Purchase price changed', 'Supplier changed', 'Notes changed']);
    expect(lines.join(' ')).not.toMatch(/14000|15000|d2|damaged/);
  });

  it('Z6 the category is named, not its id', () => {
    expect(changes({ categoryId: 'tab' })).toEqual(['Category: Smartphone → Tablet']);
  });

  it('Z7 several changes give one line each, in form order', () => {
    expect(changes({ color: 'Blue', mrp: '19999', serialNumber: 'S1' })).toEqual([
      'Serial number: none → S1',
      'Colour: Black → Blue',
      'MRP: 18999 → 19999',
    ]);
  });
});
