import { describe, expect, it } from 'vitest';
import { calculateEMI } from '@retailerp/shared-utils';

const schedule = (over: Partial<Parameters<typeof calculateEMI>[0]> = {}) =>
  calculateEMI({ sellingPrice: 25000, downPayment: 5000, interestRate: 2, fileCharge: 0, numInstallments: 7, startDate: '2026-08-15', ...over });
const sum = (rows: Array<{ amount: number }>) => Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;

describe('EM. EMI schedule of a new sale', () => {
  it('EM1 the first EMI falls one month after the sale date, not after today', () => {
    expect(schedule().schedule.slice(0, 3).map((e) => e.dueDate)).toEqual(['2026-09-15', '2026-10-15', '2026-11-15']);
  });

  it('EM2 a month-end sale uses the last day of shorter months and returns to its own day after', () => {
    expect(schedule({ startDate: '2027-12-31', numInstallments: 5 }).schedule.map((e) => e.dueDate))
      .toEqual(['2028-01-31', '2028-02-29', '2028-03-31', '2028-04-30', '2028-05-31']);
  });

  it('EM3 the last EMI absorbs the rounding, so the EMIs add up to the total payable', () => {
    const under = schedule(); // 22,800 / 7 = 3,257.14
    expect(under.schedule.map((e) => e.amount)).toEqual([3257, 3257, 3257, 3257, 3257, 3257, 3258]);
    const over = schedule({ sellingPrice: 15000, interestRate: 0, numInstallments: 6 }); // 10,000 / 6 = 1,666.67
    expect(over.schedule.map((e) => e.amount)).toEqual([1667, 1667, 1667, 1667, 1667, 1665]);
    const paise = schedule({ sellingPrice: 15333.33, interestRate: 1.5, fileCharge: 99.99 });
    expect(sum(paise.schedule)).toBe(paise.totalPayable);
  });

  it('EM4 a small loan over many months never ends in a zero or negative EMI', () => {
    const { schedule: rows, totalPayable } = schedule({ sellingPrice: 100, downPayment: 0, interestRate: 0, numInstallments: 60 });
    expect(Math.min(...rows.map((r) => r.amount))).toBeGreaterThan(0);
    expect(sum(rows)).toBe(totalPayable);
  });
});
