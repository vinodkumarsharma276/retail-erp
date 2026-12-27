import { afterEach, describe, expect, it, vi } from 'vitest';
import { businessDay, isoDay } from '../../src/utils/business-date.js';

describe('The shops\' calendar day', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('changes at midnight in India, or in SCHEDULER_TZ when that is set', () => {
    const at = (time: string) => isoDay(businessDay(new Date(time)));
    vi.stubEnv('SCHEDULER_TZ', '');
    expect([at('2026-10-04T18:29:59Z'), at('2026-10-04T18:30:00Z')]).toEqual(['2026-10-04', '2026-10-05']);
    vi.stubEnv('SCHEDULER_TZ', 'America/New_York');
    expect(at('2026-10-05T03:59:59Z')).toBe('2026-10-04');
  });
});
