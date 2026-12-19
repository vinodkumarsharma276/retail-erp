import { describe, expect, it } from 'vitest';
import { summariseSpecs } from '../../src/modules/products/products.specs.js';

/** AA — What one stock-list line says about the units behind it. */
describe('AA. Specs of a model line', () => {
  it('AA1 units that agree show the value once', () => {
    expect(summariseSpecs([{ screen_size: 55 }, { screen_size: '55' }])).toEqual({ screen_size: '55' });
  });

  it('AA2 variants are listed, then counted', () => {
    expect(summariseSpecs([{ ram: '6 GB' }, { ram: '8 GB' }])).toEqual({ ram: '6 GB / 8 GB' });
    expect(summariseSpecs([{ c: 'Red' }, { c: 'Blue' }, { c: 'Green' }, { c: 'Black' }]))
      .toEqual({ c: 'Red / Blue / +2 more' });
  });

  it('AA3 a unit missing the detail does not count as a variant', () => {
    expect(summariseSpecs([{ ram: '8 GB' }, {}, { ram: '' }, { ram: null }])).toEqual({ ram: '8 GB' });
  });

  it('AA4 case differences are one value; ticks read Yes/No', () => {
    expect(summariseSpecs([{ r: 'Full HD' }, { r: 'full hd' }, { smart: true }])).toEqual({ r: 'Full HD', smart: 'Yes' });
  });

  it('AA5 IMEIs and import bookkeeping are not specifications', () => {
    expect(summariseSpecs([{ imeiNumbers: ['350000000000001'], needsReview: true, priceNotSet: true }])).toEqual({});
  });
});
