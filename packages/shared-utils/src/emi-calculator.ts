import type { EMICalculationInput, EMICalculationResult } from '@retailerp/shared-types';

/**
 * Calculates the EMI schedule of a self-finance sale.
 *
 * Total = Principal + (Principal × interestRate/100 × numInstallments) + fileCharge (flat interest)
 * EMI = Total / numInstallments, in whole rupees; the last EMI absorbs the
 * rounding so the EMIs add up to the total exactly.
 * EMIs fall on the sale date's day of each following month, or on the last day
 * of a month too short to have it (31 Jan → 28 Feb → 31 Mar).
 */
export function calculateEMI(input: EMICalculationInput): EMICalculationResult {
  const { sellingPrice, downPayment, interestRate, fileCharge, numInstallments, startDate } = input;

  const toPaise = (value: number) => Math.round(value * 100) / 100;
  const principal = toPaise(sellingPrice - downPayment);
  const totalInterest = toPaise(principal * (interestRate / 100) * numInstallments);
  const totalPayable = toPaise(principal + totalInterest + fileCharge);

  const lastFor = (emi: number) => toPaise(totalPayable - emi * (numInstallments - 1));
  let emiAmount = Math.round(totalPayable / numInstallments);
  // A few rupees over many months: rounding up would leave nothing for the last EMI.
  if (lastFor(emiAmount) <= 0) emiAmount = Math.floor((totalPayable / numInstallments) * 100) / 100;

  const schedule: EMICalculationResult['schedule'] = [];
  for (let i = 1; i <= numInstallments; i++) {
    schedule.push({
      installmentNumber: i,
      dueDate: addMonths(startDate, i),
      amount: i === numInstallments ? lastFor(emiAmount) : emiAmount,
    });
  }

  return {
    principal,
    totalInterest,
    fileCharge,
    totalPayable,
    emiAmount,
    schedule,
  };
}

/** `YYYY-MM-DD`, `months` later. Dates are plain days, so all of it is in UTC. */
function addMonths(start: string | Date, months: number): string {
  const from = new Date(start);
  const due = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + 1, 0)).getUTCDate();
  due.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return due.toISOString().split('T')[0];
}

/**
 * Recalculates EMI for a different number of installments (real-time preview).
 */
export function recalculateEMIForMonths(
  input: Omit<EMICalculationInput, 'numInstallments'>,
  newMonths: number,
): EMICalculationResult {
  return calculateEMI({ ...input, numInstallments: newMonths });
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}
