import { describe, expect, it } from 'vitest';
import { mergeEdits } from '@retailerp/shared-utils';

describe('mergeEdits', () => {
  const base = { name: 'ASHA', area: 'KHORA', mobile: '9876543210', more: ['1 Road'] };

  it('keeps my edits, takes theirs, and reports what we both changed', () => {
    const mine = { ...base, name: 'ASHA DEVI', mobile: '9876500001' };
    const latest = { ...base, area: 'NOIDA', mobile: '9876500002', more: ['1 Road', '2 Road'] };
    expect(mergeEdits(base, mine, latest)).toEqual({
      merged: { name: 'ASHA DEVI', area: 'NOIDA', mobile: '9876500001', more: ['1 Road', '2 Road'] },
      theirs: ['area', 'more'],
      both: ['mobile'],
    });
  });

  it('is no conflict when we both made the same change', () => {
    const same = { ...base, area: 'NOIDA' };
    expect(mergeEdits(base, same, same)).toEqual({ merged: same, theirs: [], both: [] });
  });
});