import { describe, expect, it } from 'vitest';
import { guessCityFromAddress } from '@retailerp/shared-utils';

describe('guessCityFromAddress', () => {
  it('finds the city in addresses as purchase sheets write them', () => {
    expect(guessCityFromAddress('R-6/238, RAJ NAGAR, GHAZIABAD, UTTAR PRADESH, MR. BHASIN - 9650492499')).toBe('Ghaziabad');
    expect(guessCityFromAddress('SANGAM VIHAR ENCLAVE,TUSYANA ECOTECHIII,, GREATER NOIDA (U.P)')).toBe('Greater Noida');
    expect(guessCityFromAddress('517, FIE, PATPARGANJ INDUSTRIAL AREA,, PATPARGANJ, East Delhi, Delhi, 110092')).toBe('Delhi');
    expect(guessCityFromAddress('J-503, NEAR SECTOR-11,12 CHOWK, SEC-9 VIJAY NAGAR,, GHAZIABAD TEL-2740929, 9717448470')).toBe('Ghaziabad');
  });

  it('falls back to the last place-like part, and gives up rather than guess a street', () => {
    expect(guessCityFromAddress('12, Station Road, Rampur, Uttar Pradesh, 244901')).toBe('Rampur');
    expect(guessCityFromAddress('B-65, Ashok Nagar, MR. VISHAL - 7838370260')).toBe('');
    expect(guessCityFromAddress('')).toBe('');
  });
});
