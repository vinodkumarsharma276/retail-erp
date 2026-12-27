import { describe, expect, it } from 'vitest';
import {
  findDuplicateDistributors,
  nameSimilarity,
  provablyDifferentBusinesses,
  SIMILAR_NAME_THRESHOLD,
  supplierPan,
} from '@retailerp/shared-utils';

/**
 * A similar name is a warning; a tax registration is evidence.
 *
 * "BRS ELECTRONICS" was flagged as "Similar to BHARDWAJ ELECTRONICS" though
 * the two have different GSTINs: on letters alone they score 0.65, all of it
 * from the word they share. Two different PANs are two legal businesses, so
 * the name no longer decides it once both sides are registered.
 */

const BRS = { companyName: 'BRS ELECTRONICS', gstNumber: '09AATFB1523C1ZO' };
const BHARDWAJ = { companyName: 'BHARDWAJ ELECTRONICS', gstNumber: '09AAKFB1234D1Z5' };

describe('the PAN a supplier is registered under', () => {
  it('reads it from the PAN, else from inside a valid GSTIN', () => {
    expect(supplierPan({ panNumber: 'aatfb1523c' })).toBe('AATFB1523C');
    expect(supplierPan({ gstNumber: '09AATFB1523C1ZO' })).toBe('AATFB1523C');
  });

  it('has none when neither is usable', () => {
    expect(supplierPan({})).toBe('');
    expect(supplierPan({ panNumber: '12345', gstNumber: 'NOT-A-GSTIN' })).toBe('');
  });
});

describe('telling two businesses apart by registration', () => {
  it('different PANs are different businesses', () => {
    expect(provablyDifferentBusinesses(BRS, BHARDWAJ)).toBe(true);
  });

  it('one business registered in two states is not "different"', () => {
    // Same PAN, different state code: the same business, caught as a PAN clash.
    expect(provablyDifferentBusinesses({ gstNumber: '09AATFB1523C1ZO' }, { gstNumber: '07AATFB1523C1ZO' })).toBe(false);
  });

  it('cannot say when either side is unregistered', () => {
    expect(provablyDifferentBusinesses(BRS, { companyName: 'BHARDWAJ ELECTRONICS' })).toBe(false);
  });
});

describe('flagging a supplier as similar to one already there', () => {
  it('the reported pair really is above the name threshold', () => {
    // So it is the registration, not a weak score, that now decides it.
    expect(nameSimilarity(BRS.companyName, BHARDWAJ.companyName)).toBeGreaterThanOrEqual(SIMILAR_NAME_THRESHOLD);
  });

  it('does not call two differently registered suppliers similar', () => {
    const [report] = findDuplicateDistributors([BRS], [{ id: 'b', ...BHARDWAJ }]);
    expect(report.similar).toEqual([]);
  });

  it('nor two new suppliers in the same list', () => {
    const [, second] = findDuplicateDistributors([{ ...BHARDWAJ, rowNumber: 1 }, { ...BRS, rowNumber: 2 }], []);
    expect(second.similar).toEqual([]);
  });

  it('still warns when the name is the only evidence there is', () => {
    const [report] = findDuplicateDistributors([{ companyName: 'BRS ELECTRONICS' }], [{ id: 'b', ...BHARDWAJ }]);
    expect(report.similar.map((s) => s.existingName)).toEqual(['BHARDWAJ ELECTRONICS']);
  });

  it('still catches a spelling slip between registered suppliers of the same PAN', () => {
    const [report] = findDuplicateDistributors(
      [{ companyName: 'JAGDEMBE ELECTRONICS', gstNumber: '09AATFB1523C1ZO' }],
      [{ id: 'j', companyName: 'JAGDAMBE ELECTRONICS', gstNumber: '07AATFB1523C1ZO' }],
    );
    expect(report.similar.map((s) => s.existingName)).toEqual(['JAGDAMBE ELECTRONICS']);
  });
});

describe('one business with two GST registrations', () => {
  const UP = { companyName: 'KAVERI SALES', gstNumber: '09AATFB1523C1ZO', panNumber: 'AATFB1523C', phone: '9811100001', bankAccountNumber: '111222333' };
  const DELHI = { ...UP, gstNumber: '07AATFB1523C1ZO' };

  it('is not a clash, though the PAN, phone and bank account are the same', () => {
    const [report] = findDuplicateDistributors([DELHI], [{ id: 'up', ...UP }]);
    expect(report.clashes).toEqual([]);
    // Still said once: the person decides whether it is the branch or a slip.
    expect(report.similar.map((s) => s.existingId)).toEqual(['up']);
  });

  it('is not a clash between two rows of one sheet either', () => {
    const [, second] = findDuplicateDistributors([{ ...UP, rowNumber: 1 }, { ...DELHI, rowNumber: 2 }], []);
    expect(second.clashes).toEqual([]);
  });

  it('is a clash when one of the two has no GSTIN to tell them apart', () => {
    const [report] = findDuplicateDistributors([{ companyName: 'KAVERI', gstNumber: '07AATFB1523C1ZO' }], [{ id: 'up', companyName: 'KAVERI SALES', panNumber: 'AATFB1523C' }]);
    expect(report.clashes).toMatchObject([{ field: 'panNumber', existingId: 'up' }]);
  });

  it('does not hide a real clash with a third record', () => {
    const [report] = findDuplicateDistributors([DELHI], [{ id: 'up', ...UP }, { id: 'again', ...DELHI, phone: null }]);
    expect(report.clashes.map((c) => [c.field, c.existingId])).toEqual([
      ['gstNumber', 'again'], ['panNumber', 'again'], ['bankAccountNumber', 'again'],
    ]);
  });
});

describe('editing a supplier', () => {
  const onFile = [
    { id: 'a', companyName: 'MOHAN TRADERS', phone: '9811100001', gstNumber: '09AATFB1523C1ZO' },
    { id: 'b', companyName: 'MOHAN TRADER', phone: '9811100001', gstNumber: '07AATFB1523C1ZO', bankAccountNumber: '111 222' },
    { id: 'c', companyName: 'SOHAN', phone: '9811100001', bankAccountNumber: '999' },
  ];

  it('is not stopped by what is already on file and not being changed', () => {
    const [report] = findDuplicateDistributors([{ excludeId: 'c', companyName: 'SOHAN', phone: '+91 98111 00001' }], onFile);
    expect([report.clashes, report.similar]).toEqual([[], []]);
    const [branch] = findDuplicateDistributors([{ excludeId: 'a', companyName: 'MOHAN TRADERS' }], onFile);
    expect([branch.clashes, branch.similar]).toEqual([[], []]);
  });

  it('is stopped by a clash the edit itself would make', () => {
    const [bank] = findDuplicateDistributors([{ excludeId: 'c', companyName: 'SOHAN', bankAccountNumber: '111-222' }], onFile);
    expect(bank.clashes).toMatchObject([{ field: 'bankAccountNumber', existingId: 'b' }]);
    // Taking the GSTIN off leaves two records of one PAN with nothing to tell them apart.
    const [gst] = findDuplicateDistributors([{ excludeId: 'a', companyName: 'MOHAN TRADERS', gstNumber: null, panNumber: 'AATFB1523C' }], onFile);
    expect(gst.clashes.map((c) => c.field)).toContain('panNumber');
  });
});
