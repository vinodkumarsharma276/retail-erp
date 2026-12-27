import { useCallback, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useCanCheck } from '../../hooks/usePermission';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import {
  ArrowLeft,
  Loader2,
  AlertCircle,
  Banknote,
  Phone,
  ExternalLink,
  Eye,
  EyeOff,
  Undo2,
  X,
  History,
  ChevronDown,
  ChevronRight,
  Pencil,
  Info,
  CalendarClock,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { useScheduleDetailQuery, useRevertPaymentMutation, useMovePaymentMutation, useCorrectPaymentMutation, useInstallmentPromisesQuery, useUpdatePenaltyPerDayMutation } from '../../hooks/useInstallments';
import { useAssignAccountsMutation, useAssignmentSummaryQuery } from '../../hooks/useCollectorAssignments';
import { CollectorOptions } from './CollectorOptions';
import { Select } from '../../components/ui/select';
import { useToastStore } from '../../stores/toast-store';
import { StatusBadge } from '../../components/StatusBadge';
import { PaymentTimeline } from '../../components/PaymentTimeline';
import { RecordPaymentDialog } from '../../components/RecordPaymentDialog';
import { PromiseDialog } from '../../components/PromiseDialog';
import { ViewSaleButton } from '../../components/ViewSaleButton';
import { PromiseChip, PromiseHistory } from '../../components/PromiseHistory';
import { dateInIndia, formatINR, formatDateIN } from '@retailerp/shared-utils';
import { InstallmentStatus } from '@retailerp/shared-types';
import { formatInstallmentLabel } from '../../lib/installment-label';

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
export function InstallmentDetailPage() {
  const { scheduleId } = useParams<{ scheduleId: string }>();
  const navigate = useNavigate();

  const { data, isLoading, isError } = useScheduleDetailQuery(scheduleId);
  // Every promise, so labels (1.1, 1.2 …) and outcomes show in history.
  const { data: promises = [] } = useInstallmentPromisesQuery({ scheduleId });
  const can = useCanCheck();
  const canCollect = can('installments.record_payment');
  // Undo / move / correct payments, cancel a mistaken promise.
  const canCorrect = can('installments.revert_payment');
  const canCancelPromise = canCorrect;
  const canCharge = can('installments.interest.apply');
  // EMIs to pre-tick in the promise dialog; null = closed.
  const [promiseFor, setPromiseFor] = useState<string[] | null>(null);

  // Payment dialog state
  const [paymentTarget, setPaymentTarget] = useState<{
    id: string;
    amount: number;
    number: number;
    initialScenario?: 'full_payment' | 'reschedule' | 'partial_reschedule';
  } | null>(null);

  // Revert dialog state
  const [revertTarget, setRevertTarget] = useState<{
    paymentId: string;
    amount: number;
    paymentMode: string;
    installmentLabel: string;
    installmentId: string;
    installmentNumber: number | null;
    /** Original payment date (YYYY-MM-DD) — pre-filled in the move-payment flow. */
    originalPaymentDate: string | null;
    dueDate: string | null;
    /** What this EMI will owe once the payment is undone. */
    owedAfterUndo: number;
  } | null>(null);
  const [revertReason, setRevertReason] = useState('');
  // "Fix mis-record" mode inside the revert dialog
  const [revertMoveEnabled, setRevertMoveEnabled] = useState(false);
  const [revertMoveTargetId, setRevertMoveTargetId] = useState('');
  const [revertMovePaymentDate, setRevertMovePaymentDate] = useState('');
  const [revertMoveInterestEnabled, setRevertMoveInterestEnabled] = useState(false);
  const [revertMoveInterestAmount, setRevertMoveInterestAmount] = useState<string>('');
  const [revertMoveInterestNotes, setRevertMoveInterestNotes] = useState('');
  const revertMutation = useRevertPaymentMutation();
  const moveMutation = useMovePaymentMutation();

  // Modify (correct wrong amount) dialog state
  const [modifyTarget, setModifyTarget] = useState<{
    paymentId: string;
    installmentId: string;
    installmentLabel: string;
    recordedAmount: number;
    /** Every payment on this EMI, newest first, so the wrong one can be picked. */
    payments: Array<{ id: string; amount: number; label: string }>;
    amountDue: number;
    amountPaid: number;
    /** Installment due date in YYYY-MM-DD — used for interest suggestion. */
    dueDate: string | null;
  } | null>(null);
  const [modifyCorrectAmount, setModifyCorrectAmount] = useState('');
  const [modifyReason, setModifyReason] = useState('');
  const [modifyApplyInterest, setModifyApplyInterest] = useState(false);
  const [modifyInterestAmount, setModifyInterestAmount] = useState('');
  const [modifyInterestNotes, setModifyInterestNotes] = useState('');
  const correctMutation = useCorrectPaymentMutation();
  const addToast = useToastStore((s) => s.addToast);
  const showRefusal = (err: unknown) =>
    addToast({
      type: 'error',
      message:
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
        'Something went wrong. Please try again.',
    });

  // Each dialog's reset, hoisted out of its render block so Escape can reach
  // it as well as the backdrop and the close button.
  const closeRevert = useCallback(() => {
    setRevertTarget(null);
    setRevertReason('');
    setRevertMoveEnabled(false);
    setRevertMoveTargetId('');
    setRevertMovePaymentDate('');
    setRevertMoveInterestEnabled(false);
    setRevertMoveInterestAmount('');
    setRevertMoveInterestNotes('');
  }, []);

  const closeModify = useCallback(() => {
    setModifyTarget(null);
    setModifyCorrectAmount('');
    setModifyReason('');
    setModifyApplyInterest(false);
    setModifyInterestAmount('');
    setModifyInterestNotes('');
  }, []);

  useEscapeKey(!!revertTarget, closeRevert);
  useEscapeKey(!!modifyTarget, closeModify);

  // Toggle to show/hide rescheduled (superseded) rows
  const [showRescheduled, setShowRescheduled] = useState(false);
  const [showTimeline, setShowTimeline] = useState(false);
  // Loading
  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  // Error
  if (isError || !data) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <AlertCircle className="h-12 w-12 text-destructive mb-4" />
        <h2 className="text-lg font-medium mb-2">Schedule Not Found</h2>
        <p className="text-sm text-muted-foreground mb-4">
          This installment account does not exist, belongs to another shop, or is not assigned to you.
        </p>
        <button
          onClick={() => navigate(-1)}
          className="flex items-center gap-2 text-sm text-primary hover:underline"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Installments
        </button>
      </div>
    );
  }

  const { schedule, installments, sale, customer, product, collectionAssigns } = data;

  const rescheduledCount = installments.filter(
    (i: any) => i.status === InstallmentStatus.RESCHEDULED,
  ).length;

  const visibleInstallments = showRescheduled
    ? installments
    : installments.filter(
        (i: any) => i.status !== InstallmentStatus.RESCHEDULED,
      );
  const promisesByInstallmentId = new Map<string, typeof promises>();
  for (const promise of promises) {
    if (promise.status === 'cancelled') continue;
    for (const installmentId of promise.coveredInstallmentIds) {
      const list = promisesByInstallmentId.get(installmentId) ?? [];
      list.push(promise);
      promisesByInstallmentId.set(installmentId, list);
    }
  }

  const actionableStatuses: string[] = [
    InstallmentStatus.UPCOMING,
    InstallmentStatus.OVERDUE,
    InstallmentStatus.DUE_TODAY,
    InstallmentStatus.PARTIALLY_PAID,
  ];

  return (
    <div>
      {/* Header */}
      <div className="flex items-center gap-4 mb-6">
        <button
          onClick={() => navigate(-1)}
          className="rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div>
          <h1 className="text-display">Installment Schedule</h1>
          <div className="flex items-center gap-2 mt-1">
            <StatusBadge status={schedule.status} />
            <span className="text-sm text-muted-foreground">
              {schedule.numInstallments} EMIs
            </span>
          </div>
        </div>
      </div>

      {/* Top section: Sale summary */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5 mb-6">
        {/* Sale + Finance details */}
        <div className="lg:col-span-3 rounded-lg border bg-card p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-medium">Sale Summary</h2>
            <ViewSaleButton saleId={sale.id} />
          </div>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <InfoRow label="Sale Number" value={sale.saleNumber} />
            <InfoRow label="Sale Date" value={formatDateIN(sale.saleDate)} />
            <InfoRow label="Total Amount" value={formatINR(sale.totalAmount)} />
            <InfoRow label="Down Payment" value={formatINR(sale.downPayment)} />
            {can('installments.view_interest_rate') && (
              <InfoRow
                label="Interest Rate"
                value={`${sale.interestRate}% / month`}
              />
            )}
            <PenaltyRateRow
              scheduleId={schedule.id}
              perDay={sale.effectivePenaltyPerDay}
              isDefault={sale.penaltyPerDayIsDefault}
              canEdit={canCharge}
            />
            <InfoRow label="File Charge" value={formatINR(sale.fileCharge)} />
            <InfoRow label="EMI Amount" value={formatINR(sale.emiAmount)} />
            <InfoRow
              label="Installments"
              value={String(sale.numInstallments)}
            />
            <InfoRow
              label="Total Payable"
              value={formatINR(schedule.totalPayable)}
            />
            {Number(schedule.creditBalance ?? 0) > 0 && (
              <InfoRow label="Credit (paid extra)" value={formatINR(Number(schedule.creditBalance))} />
            )}
            <CollectorRow
              scheduleId={schedule.id}
              collector={collectionAssigns[0]?.employee}
              canAssign={can('installments.assign_to_employee') && schedule.status === 'active'}
              onError={showRefusal}
            />
          </dl>
        </div>

        {/* Customer + Product cards */}
        <div className="lg:col-span-2 space-y-6">
          {/* Customer */}
          <div className="rounded-lg border bg-card p-6">
            <h2 className="text-lg font-medium mb-3">Customer</h2>
            <dl className="space-y-2">
              <InfoRow label="Name" value={customer.name} />
              <div>
                <dt className="text-sm font-medium text-muted-foreground">
                  Phone
                </dt>
                <dd className="mt-0.5">
                  <a
                    href={`tel:${customer.phone}`}
                    className="flex items-center gap-1 text-sm text-primary hover:underline"
                  >
                    <Phone className="h-3.5 w-3.5" />
                    {customer.phone}
                  </a>
                </dd>
              </div>
              <InfoRow label="Code" value={customer.customerCode} />
              {customer.city && (
                <InfoRow label="City" value={customer.city} />
              )}
            </dl>
            <Link
              to={`/customers/${customer.id}`}
              className="mt-3 inline-block text-sm text-primary hover:underline"
            >
              View Customer
            </Link>
          </div>

          {/* Product */}
          <div className="rounded-lg border bg-card p-6">
            <h2 className="text-lg font-medium mb-3">Product</h2>
            <dl className="space-y-2">
              <InfoRow label="Brand" value={product.brand} />
              <InfoRow label="Model" value={product.modelNumber} />
              {product.serialNumber && (
                <InfoRow label="Serial Number" value={product.serialNumber} />
              )}
            </dl>
            <Link
              to={`/products/${product.id}`}
              className="mt-3 inline-block text-sm text-primary hover:underline"
            >
              View Product
            </Link>
          </div>
        </div>
      </div>

      {/* Middle section: Payment Timeline (collapsed by default) */}
      {can('installments.payment_timeline') && (
      <div className="rounded-lg border bg-card mb-6">
        <button
          type="button"
          onClick={() => setShowTimeline((v) => !v)}
          className="w-full flex items-center justify-between gap-2 p-6 text-left hover:bg-muted/30 transition-colors rounded-lg"
          aria-expanded={showTimeline}
        >
          <div className="flex items-center gap-2">
            <History className="h-5 w-5 text-muted-foreground" />
            <h2 className="text-lg font-medium">Payment Timeline & Activity Log</h2>
          </div>
          {showTimeline ? (
            <ChevronDown className="h-5 w-5 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-5 w-5 text-muted-foreground" />
          )}
        </button>
        {showTimeline && (
          <div className="px-6 pb-6 -mt-2">
            <PaymentTimeline scheduleId={scheduleId!} />
          </div>
        )}
      </div>
      )}

      <PromiseHistory
        promises={promises}
        canCancel={canCancelPromise}
        onAdd={canCollect && installments.some((i: any) => Number(i.remainingAmount) > 0) ? () => setPromiseFor([]) : undefined}
      />

      {/* Bottom section: Installment table */}
      <div className="rounded-lg border bg-card p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-medium">All Installments</h2>
          {rescheduledCount > 0 && (
            <button
              onClick={() => setShowRescheduled((v) => !v)}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              {showRescheduled ? (
                <EyeOff className="h-3.5 w-3.5" />
              ) : (
                <Eye className="h-3.5 w-3.5" />
              )}
              {showRescheduled
                ? 'Hide rescheduled'
                : `Show ${rescheduledCount} rescheduled`}
            </button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                  #
                </th>
                <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                  Due Date
                </th>
                <th className="px-3 py-2.5 text-right font-medium text-muted-foreground">
                  Amount Due
                </th>
                <th className="px-3 py-2.5 text-right font-medium text-muted-foreground">
                  Amount Paid
                </th>
                <th className="px-3 py-2.5 text-right font-medium text-muted-foreground">
                  Remaining
                </th>
                <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                  Status
                </th>
                <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                  Payment Date
                </th>
                <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                  Mode
                </th>
                <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleInstallments.map((inst) => {
                const remNum = Number(inst.remainingAmount) || 0;
                const statusActionable = actionableStatuses.includes(inst.status);
                const canPay = canCollect && statusActionable && remNum > 0;
                // Payments come newest first.
                const lastPayment = inst.payments?.[0] ?? null;
                const activePromises = promisesByInstallmentId.get(inst.id) ?? [];

                return (
                  <tr
                    key={inst.id}
                    className={cn(
                      'border-b last:border-0 transition-colors',
                      inst.status === InstallmentStatus.OVERDUE &&
                        'bg-red-50/50 dark:bg-red-950/20',
                      inst.status === InstallmentStatus.RESCHEDULED &&
                        'bg-gray-50/50 dark:bg-gray-800/30 opacity-60',
                    )}
                  >
                    <td className="px-3 py-2.5 font-medium">
                      {formatInstallmentLabel(inst).replace(/^#/, '')}
                      {inst.rescheduledFromId && (
                        <span className="ml-1 text-xs text-amber-600 font-normal">(Remainder)</span>
                      )}
                      {inst.notes?.includes('Early collection scheduled') && (
                        <span className="ml-1 text-xs text-blue-600 font-normal">(Early)</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      {formatDateIN(inst.dueDate)}
                      {activePromises.length > 0 && (
                        <div className="mt-1 space-y-1">
                          {activePromises.map((promise) => (
                            <div key={promise.id}>
                              <PromiseChip promise={promise} />
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right font-medium">
                      {formatINR(inst.amountDue)}
                      <AmountDueReasons inst={inst} />
                    </td>
                    <td className="px-3 py-2.5 text-right text-green-600">
                      {formatINR(inst.amountPaid)}
                    </td>
                    <td
                      className={cn(
                        'px-3 py-2.5 text-right',
                        inst.remainingAmount > 0
                          ? 'text-red-600 font-medium'
                          : 'text-muted-foreground',
                      )}
                    >
                      {formatINR(inst.remainingAmount)}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge status={inst.status} />
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {lastPayment
                        ? formatDateIN(lastPayment.paymentDate)
                        : '--'}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {lastPayment ? <PaymentModes payments={inst.payments} /> : '--'}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        {canPay && (
                          <button
                            onClick={() =>
                              setPaymentTarget({
                                id: inst.id,
                                amount: remNum,
                                number: inst.installmentNumber,
                              })
                            }
                            className={cn(
                              'flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground',
                              'hover:bg-primary-hover transition-colors',
                            )}
                          >
                            <Banknote className="h-3 w-3" />
                            Pay
                          </button>
                        )}
                        {canCollect && remNum > 0 && statusActionable && (
                          <button
                            onClick={() => setPromiseFor([inst.id])}
                            title="Customer gave a date to pay — no money today"
                            className={cn(
                              'flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground',
                              'hover:bg-muted transition-colors',
                            )}
                          >
                            <CalendarClock className="h-3 w-3" />
                            Promise
                          </button>
                        )}
                        {/*
                         * "Reschedule" removed. EMIs are never moved any more, and
                         * its endpoint no longer exists. A customer's new date is
                         * recorded as a promise instead (see Part payment, and the
                         * planned "Record promise" action for no-payment cases).
                         */}
                        {inst.isRescheduled && inst.rescheduledTo && (
                          <span className="text-xs text-muted-foreground flex items-center gap-1">
                            <ExternalLink className="h-3 w-3" />
                            Moved to #{inst.rescheduledTo.installmentNumber}
                          </span>
                        )}
                        {canCorrect && lastPayment && inst.status !== 'rescheduled' && (
                          <button
                            onClick={() =>
                              setRevertTarget({
                                paymentId: lastPayment.id,
                                amount: Number(lastPayment.amount),
                                paymentMode: lastPayment.paymentMode,
                                installmentLabel: formatInstallmentLabel(inst),
                                installmentId: inst.id,
                                installmentNumber: inst.installmentNumber ?? null,
                                originalPaymentDate: lastPayment.paymentDate
                                  ? typeof lastPayment.paymentDate === 'string'
                                    ? lastPayment.paymentDate.split('T')[0]
                                    : new Date(lastPayment.paymentDate).toISOString().split('T')[0]
                                  : null,
                                dueDate: inst.dueDate
                                  ? typeof inst.dueDate === 'string'
                                    ? inst.dueDate.split('T')[0]
                                    : new Date(inst.dueDate).toISOString().split('T')[0]
                                  : null,
                                owedAfterUndo: owedAfterUndo(inst, lastPayment),
                              })
                            }
                            title="Undo last payment"
                            className={cn(
                              'flex items-center gap-1 rounded-md border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/30 px-2 py-1 text-xs font-medium text-red-600 dark:text-red-400',
                              'hover:bg-red-100 dark:hover:bg-red-900/40 transition-colors',
                            )}
                          >
                            <Undo2 className="h-3 w-3" />
                            Undo
                          </button>
                        )}
                        {/* Modify — correct a payment recorded with the wrong amount */}
                        {canCorrect && lastPayment && inst.status === 'paid' && (
                          <button
                            onClick={() => {
                              setModifyTarget({
                                paymentId: lastPayment.id,
                                installmentId: inst.id,
                                installmentLabel: formatInstallmentLabel(inst),
                                recordedAmount: Number(lastPayment.amount),
                                payments: inst.payments.map((p) => ({
                                  id: p.id,
                                  amount: Number(p.amount),
                                  label: `${formatINR(p.amount)} · ${paymentModeLabel(p.paymentMode)} · ${formatDateIN(p.paymentDate)}`,
                                })),
                                amountDue: Number(inst.amountDue),
                                amountPaid: Number(inst.amountPaid),
                                dueDate: inst.dueDate
                                  ? typeof inst.dueDate === 'string'
                                    ? inst.dueDate.split('T')[0]
                                    : new Date(inst.dueDate).toISOString().split('T')[0]
                                  : null,
                              });
                              setModifyCorrectAmount('');
                              setModifyReason('');
                              setModifyApplyInterest(false);
                              setModifyInterestAmount('');
                              setModifyInterestNotes('');
                            }}
                            title="Correct recorded amount"
                            className={cn(
                              'flex items-center gap-1 rounded-md border border-orange-300 dark:border-orange-700 bg-orange-50 dark:bg-orange-950/30 px-2 py-1 text-xs font-medium text-orange-700 dark:text-orange-400',
                              'hover:bg-orange-100 dark:hover:bg-orange-900/40 transition-colors',
                            )}
                          >
                            <Pencil className="h-3 w-3" />
                            Modify
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Payment dialog */}
      {paymentTarget && (
        <RecordPaymentDialog
          installmentId={paymentTarget.id}
          amountDue={paymentTarget.amount}
          initialScenario={paymentTarget.initialScenario}
          installmentNumber={paymentTarget.number}
          scheduleId={scheduleId}
          onSuccess={() => setPaymentTarget(null)}
          onClose={() => setPaymentTarget(null)}
        />
      )}

      {promiseFor && scheduleId && (
        <PromiseDialog
          scheduleId={scheduleId}
          customerId={customer.id}
          customerName={customer.name}
          installments={installments
            .filter((i: any) => i.parentInstallmentNumber == null && i.status !== InstallmentStatus.RESCHEDULED)
            .map((i: any) => ({
              id: i.id,
              installmentNumber: i.installmentNumber,
              dueDate: String(i.dueDate).slice(0, 10),
              remainingAmount: Number(i.remainingAmount),
            }))}
          defaultCoveredIds={promiseFor.length > 0 ? promiseFor : undefined}
          onClose={() => setPromiseFor(null)}
        />
      )}

      {/* Revert payment confirmation dialog */}
      {revertTarget && (() => {
        return (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/50" onClick={closeRevert} />
          <div className="relative z-10 w-full max-w-4xl rounded-lg border bg-card p-6 shadow-xl mx-4 max-h-[90vh] overflow-y-auto overflow-x-hidden scrollbar-auto">
            {/* Header */}
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-lg font-medium">Undo Payment</h3>
                <p className="text-sm text-muted-foreground">{revertTarget.installmentLabel}</p>
              </div>
              <button onClick={closeRevert} className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors">
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Two-column layout */}
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_18rem] gap-6">
              {/* ── Left column: form ──────────────────────────────── */}
              <div className="space-y-4 min-w-0">

            {/* Reason — auto-generated; user can override */}
            {(() => {
              const targetInst = revertMoveEnabled && revertMoveTargetId
                ? installments.find((i: any) => i.id === revertMoveTargetId)
                : null;
              const autoReason = revertMoveEnabled && targetInst
                ? `Payment of ${formatINR(revertTarget.amount)} on installment ${revertTarget.installmentLabel} moved to installment ${formatInstallmentLabel(targetInst)}.`
                : `Reverting payment of ${formatINR(revertTarget.amount)} on installment ${revertTarget.installmentLabel}.`;
              const displayValue = revertReason || autoReason;
              const isAuto = !revertReason;
              return (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-sm font-medium">Reason</label>
                    {isAuto && (
                      <span className="text-xs text-muted-foreground italic">auto-generated — edit if needed</span>
                    )}
                  </div>
                  <textarea
                    rows={2}
                    value={displayValue}
                    onChange={(e) => setRevertReason(e.target.value)}
                    placeholder="e.g. Wrong amount entered, wrong installment selected..."
                    className={cn(
                      'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                      'placeholder:text-muted-foreground',
                      'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                    )}
                  />
                </div>
              );
            })()}

            {/* ── What will happen ───────────────────────────────────── */}
            <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 dark:bg-slate-900/30 dark:border-slate-800 p-3 text-xs text-slate-700 dark:text-slate-300">
              <Info className="h-3.5 w-3.5 mt-0.5 shrink-0 text-slate-400" />
              <div className="space-y-1">
                {revertMoveEnabled ? (
                  <p>
                    The {formatINR(revertTarget.amount)} goes to the installment you choose. If that is more than it
                    owes, the rest goes to the oldest unpaid installment, and only then to credit.
                  </p>
                ) : (
                  <p>
                    <span className="font-medium">After undo:</span> {formatINR(revertTarget.owedAfterUndo)} will be owed
                    on installment {revertTarget.installmentLabel}. Other payments stay as they are.
                  </p>
                )}
                <p>
                  {revertMoveEnabled
                    ? 'A shortfall this payment spread over later installments, or a deduction it earned, is taken back.'
                    : 'Anything this payment caused is undone with it: a shortfall spread over later installments, an early-payment deduction, interest waived by a final settlement, or credit from paying extra.'}
                </p>
              </div>
            </div>

            {/* ── Fix Mis-record section ─────────────────────────────── */}
            {(() => {
              const moveTargetOptions = installments.filter(
                (i: any) =>
                  i.id !== revertTarget.installmentId &&
                  i.status !== 'rescheduled' &&
                  Number(i.remainingAmount) > 0,
              );

              let targetSuggestedInterest = 0;
              if (revertMoveEnabled && revertMoveTargetId) {
                const targetInst = installments.find((i: any) => i.id === revertMoveTargetId);
                if (targetInst?.dueDate) {
                  const targetDaysOverdue = daysPastDue(targetInst.dueDate);
                  const dailyRate = Number(sale?.interestRate ?? 0) / 100 / 30;
                  targetSuggestedInterest =
                    Math.round(Number(targetInst.remainingAmount) * dailyRate * targetDaysOverdue * 100) / 100;
                }
              }

              return (
                <div className="rounded-lg border border-blue-200 bg-blue-50 dark:bg-blue-900/20 dark:border-blue-900/40 p-3 space-y-3">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={revertMoveEnabled}
                      onChange={(e) => {
                        setRevertMoveEnabled(e.target.checked);
                        if (e.target.checked) {
                          setRevertMovePaymentDate(revertTarget.originalPaymentDate ?? '');
                        } else {
                          setRevertMoveTargetId('');
                          setRevertMovePaymentDate('');
                          setRevertMoveInterestEnabled(false);
                          setRevertMoveInterestAmount('');
                          setRevertMoveInterestNotes('');
                        }
                      }}
                      className="mt-0.5 rounded border-blue-300"
                    />
                    <div>
                      <p className="text-sm font-semibold text-blue-900 dark:text-blue-200">
                        Fix mis-recorded payment
                      </p>
                      <p className="text-xs text-blue-700 dark:text-blue-300">
                        Move this payment to the correct installment instead of just reverting it.
                      </p>
                    </div>
                  </label>

                  {revertMoveEnabled && (
                    <div className="space-y-3 pl-6">
                      <div>
                        <label className="block text-xs font-medium text-blue-800 dark:text-blue-300 mb-1">
                          Move payment to installment <span className="text-destructive">*</span>
                        </label>
                        <select
                          value={revertMoveTargetId}
                          onChange={(e) => {
                            setRevertMoveTargetId(e.target.value);
                            setRevertMoveInterestEnabled(false);
                            setRevertMoveInterestAmount('');
                          }}
                          className="w-full rounded-md border bg-field px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                        >
                          <option value="">— Select installment —</option>
                          {moveTargetOptions.map((i: any) => (
                            <option key={i.id} value={i.id}>
                              {formatInstallmentLabel(i)} · Due {formatDateIN(i.dueDate)} · Remaining {formatINR(i.remainingAmount)}
                            </option>
                          ))}
                        </select>
                        {moveTargetOptions.length === 0 && (
                          <p className="text-xs text-muted-foreground mt-1">No eligible target installments found.</p>
                        )}
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-blue-800 dark:text-blue-300 mb-1">
                          Payment date (when customer actually paid)
                        </label>
                        <input
                          type="date"
                          value={revertMovePaymentDate}
                          onChange={(e) => setRevertMovePaymentDate(e.target.value)}
                          className="rounded-md border bg-field px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                        />
                        {revertTarget.originalPaymentDate && (
                          <button
                            type="button"
                            onClick={() => setRevertMovePaymentDate(revertTarget.originalPaymentDate!)}
                            className="ml-2 text-xs text-primary hover:underline"
                          >
                            use original ({revertTarget.originalPaymentDate})
                          </button>
                        )}
                      </div>

                      {canCharge && revertMoveTargetId && targetSuggestedInterest > 0 && (
                        <div className="rounded-md border border-amber-200 bg-amber-50 dark:bg-amber-900/20 p-2 space-y-1.5">
                          <label className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={revertMoveInterestEnabled}
                              onChange={(e) => {
                                setRevertMoveInterestEnabled(e.target.checked);
                                if (e.target.checked && !revertMoveInterestAmount) {
                                  setRevertMoveInterestAmount(String(targetSuggestedInterest));
                                }
                              }}
                              className="mt-0.5 rounded border-amber-300"
                            />
                            <span>
                              Apply overdue interest on target installment · suggested {formatINR(targetSuggestedInterest)}
                            </span>
                          </label>
                          {revertMoveInterestEnabled && (
                            <div className="space-y-1 pl-5">
                              <div className="flex items-center gap-2">
                                <input
                                  type="number"
                                  step="0.01"
                                  value={revertMoveInterestAmount}
                                  onChange={(e) => setRevertMoveInterestAmount(e.target.value)}
                                  placeholder={String(targetSuggestedInterest)}
                                  className="flex-1 rounded-md border bg-field px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                                />
                                <button
                                  type="button"
                                  onClick={() => setRevertMoveInterestAmount(String(targetSuggestedInterest))}
                                  className="shrink-0 text-xs text-primary hover:underline"
                                >
                                  use
                                </button>
                              </div>
                              <input
                                type="text"
                                value={revertMoveInterestNotes}
                                onChange={(e) => setRevertMoveInterestNotes(e.target.value)}
                                placeholder="Note (optional)"
                                className="w-full rounded-md border bg-field px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ── Action buttons ─────────────────────────────────────── */}
            {revertMoveEnabled ? (
              <button
                type="button"
                disabled={!revertMoveTargetId || moveMutation.isPending}
                onClick={() => {
                  const targetInst2 = installments.find((i: any) => i.id === revertMoveTargetId);
                  const autoReasonMove = targetInst2
                    ? `Payment of ${formatINR(revertTarget.amount)} on installment ${revertTarget.installmentLabel} moved to installment ${formatInstallmentLabel(targetInst2)}.`
                    : `Payment moved from installment ${revertTarget.installmentLabel}.`;
                  const interestPayload =
                    revertMoveInterestEnabled && Number(revertMoveInterestAmount) > 0
                      ? { amount: Number(revertMoveInterestAmount), notes: revertMoveInterestNotes.trim() || undefined }
                      : undefined;
                  moveMutation.mutate(
                    {
                      paymentId: revertTarget.paymentId,
                      targetInstallmentId: revertMoveTargetId,
                      reason: revertReason.trim() || autoReasonMove,
                      paymentDate: revertMovePaymentDate || undefined,
                      applyInterestOnTarget: interestPayload,
                    },
                    { onSuccess: closeRevert, onError: showRefusal },
                  );
                }}
                className={cn(
                  'w-full flex items-center justify-center gap-2 rounded-md bg-blue-600 px-5 py-2.5 text-sm font-medium text-white',
                  'hover:bg-blue-700 transition-colors',
                  'disabled:opacity-50 disabled:cursor-not-allowed',
                )}
              >
                {moveMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Undo2 className="h-4 w-4" />
                )}
                Move Payment
              </button>
            ) : (
              <button
                type="button"
                disabled={revertMutation.isPending}
                onClick={() => {
                  const autoReasonRevert = `Reverting payment of ${formatINR(revertTarget.amount)} on installment ${revertTarget.installmentLabel}.`;
                  revertMutation.mutate(
                    {
                      paymentId: revertTarget.paymentId,
                      reason: revertReason.trim() || autoReasonRevert,
                    },
                    { onSuccess: closeRevert, onError: showRefusal },
                  );
                }}
                className={cn(
                  'w-full flex items-center justify-center gap-2 rounded-md bg-red-600 px-5 py-2.5 text-sm font-medium text-white',
                  'hover:bg-red-700 transition-colors',
                  'disabled:opacity-50 disabled:cursor-not-allowed',
                )}
              >
                {revertMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Undo2 className="h-4 w-4" />
                )}
                Confirm Undo
              </button>
            )}

              </div>{/* end left column */}

              {/* ── Right column: summary sidebar ──────────────────── */}
              <aside className="space-y-3 min-w-0">
                <div className="rounded-lg border bg-muted/30 p-4">
                  <p className="text-xs uppercase tracking-wide text-muted-foreground mb-2">Summary</p>
                  <dl className="space-y-1.5 text-sm">
                    <div className="flex justify-between">
                      <dt className="text-muted-foreground">Installment</dt>
                      <dd className="font-medium">{revertTarget.installmentLabel}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-muted-foreground">Payment recorded</dt>
                      <dd className="font-medium">
                        {formatINR(revertTarget.amount)} · {paymentModeLabel(revertTarget.paymentMode)}
                      </dd>
                    </div>
                    {revertTarget.dueDate && (
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">Due date</dt>
                        <dd className="font-medium">{formatDateIN(revertTarget.dueDate)}</dd>
                      </div>
                    )}
                    {revertTarget.originalPaymentDate && (
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">Paid on</dt>
                        <dd className="font-medium">{formatDateIN(revertTarget.originalPaymentDate)}</dd>
                      </div>
                    )}
                    {!revertMoveEnabled && (
                      <div className="flex justify-between border-t pt-1.5 mt-1.5">
                        <dt className="text-muted-foreground">Owed after undo</dt>
                        <dd className="font-semibold text-red-600">{formatINR(revertTarget.owedAfterUndo)}</dd>
                      </div>
                    )}
                  </dl>
                </div>

                <button
                  type="button"
                  onClick={closeRevert}
                  className="w-full rounded-md border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                >
                  Cancel
                </button>
              </aside>
            </div>{/* end grid */}
          </div>
        </div>
        );
      })()}

      {/* ── Modify (correct wrong amount) dialog ─────────────────────────── */}
      {modifyTarget && (() => {
        const shortfall = Math.max(0, modifyTarget.recordedAmount - (Number(modifyCorrectAmount) || 0));
        const hasValidCorrect = Number(modifyCorrectAmount) > 0 && Number(modifyCorrectAmount) < modifyTarget.recordedAmount;

        // Suggested interest on the shortfall (from installment due date → today)
        let suggestedInterestOnShortfall = 0;
        if (shortfall > 0 && modifyTarget.dueDate) {
          const daysOverdue = daysPastDue(modifyTarget.dueDate);
          const dailyRate = Number(sale?.interestRate ?? 0) / 100 / 30;
          suggestedInterestOnShortfall = Math.round(shortfall * dailyRate * daysOverdue * 100) / 100;
        }

        const interestAmt = modifyApplyInterest ? Number(modifyInterestAmount) || 0 : 0;
        // The EMI's other payments stay; the difference is owed on this EMI again.
        const paidAfter = modifyTarget.amountPaid - shortfall;
        const owedAfter = Math.max(0, modifyTarget.amountDue - paidAfter) + interestAmt;

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center">
            <div className="absolute inset-0 bg-black/50" onClick={closeModify} />
            <div className="relative z-10 w-full max-w-lg rounded-lg border bg-card p-6 shadow-xl mx-4 max-h-[90vh] overflow-y-auto scrollbar-auto">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-medium text-orange-600">Modify Payment</h3>
                <button onClick={closeModify} className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors">
                  <X className="h-5 w-5" />
                </button>
              </div>

              {/* Context */}
              <div className="mb-4 rounded-lg border bg-muted/40 px-4 py-3 text-sm space-y-1">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Installment</span>
                  <span className="font-medium">{modifyTarget.installmentLabel}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Recorded amount</span>
                  <span className="font-semibold text-foreground">{formatINR(modifyTarget.recordedAmount)}</span>
                </div>
              </div>

              {modifyTarget.payments.length > 1 && (
                <div className="mb-4">
                  <label htmlFor="modify-payment" className="block text-sm font-medium mb-1.5">
                    Which payment is wrong?
                  </label>
                  <select
                    id="modify-payment"
                    value={modifyTarget.paymentId}
                    onChange={(e) => {
                      const picked = modifyTarget.payments.find((p) => p.id === e.target.value);
                      if (!picked) return;
                      setModifyTarget({ ...modifyTarget, paymentId: picked.id, recordedAmount: picked.amount });
                      setModifyCorrectAmount('');
                      setModifyApplyInterest(false);
                      setModifyInterestAmount('');
                    }}
                    className="w-full rounded-md border bg-field px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  >
                    {modifyTarget.payments.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </div>
              )}

              {/* Correct amount input */}
              <div className="mb-4">
                <label className="block text-sm font-medium mb-1.5">
                  Actual amount received <span className="text-destructive">*</span>
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={modifyCorrectAmount}
                  onChange={(e) => {
                    setModifyCorrectAmount(e.target.value);
                    setModifyApplyInterest(false);
                    setModifyInterestAmount('');
                  }}
                  placeholder={`Must be less than ${formatINR(modifyTarget.recordedAmount)}`}
                  className="w-full rounded-md border bg-field px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
                {hasValidCorrect && (
                  <p className="mt-1 text-xs text-orange-600 font-medium">
                    Shortfall: {formatINR(shortfall)}
                  </p>
                )}
                {modifyCorrectAmount && !hasValidCorrect && (
                  <p className="mt-1 text-xs text-destructive">
                    Must be a positive number less than {formatINR(modifyTarget.recordedAmount)}.
                  </p>
                )}
              </div>

              {/* What the EMI will look like */}
              {hasValidCorrect && (
                <div className="mb-4 flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 dark:bg-slate-900/30 dark:border-slate-800 p-3 text-xs text-slate-700 dark:text-slate-300">
                  <Info className="h-3.5 w-3.5 mt-0.5 shrink-0 text-slate-400" />
                  <div>
                    <span className="font-medium">After correction:</span>{' '}
                    {formatINR(paidAfter)} paid and {formatINR(owedAfter)} still owed on installment{' '}
                    {modifyTarget.installmentLabel}. Other payments are not changed. If paying this EMI early earned a
                    deduction, it is taken back while anything is still owed.
                  </div>
                </div>
              )}

              {/* Optional interest on shortfall */}
              {canCharge && hasValidCorrect && suggestedInterestOnShortfall > 0 && (
                <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-900/40 p-3 space-y-2">
                  <div>
                    <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                      Overdue interest on shortfall
                    </p>
                    <p className="text-xs text-amber-800 dark:text-amber-300">
                      Suggested {formatINR(suggestedInterestOnShortfall)} on shortfall of {formatINR(shortfall)} from due date to today.
                    </p>
                  </div>
                  <label className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={modifyApplyInterest}
                      onChange={(e) => {
                        setModifyApplyInterest(e.target.checked);
                        if (e.target.checked && !modifyInterestAmount) {
                          setModifyInterestAmount(String(suggestedInterestOnShortfall));
                        }
                      }}
                      className="mt-0.5 rounded border-amber-300"
                    />
                    <span>Add this interest to the EMI</span>
                  </label>
                  {modifyApplyInterest && (
                    <div className="space-y-1.5 pl-6">
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          step="0.01"
                          value={modifyInterestAmount}
                          onChange={(e) => setModifyInterestAmount(e.target.value)}
                          placeholder={String(suggestedInterestOnShortfall)}
                          className="flex-1 rounded-md border bg-field px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                        />
                        <button
                          type="button"
                          onClick={() => setModifyInterestAmount(String(suggestedInterestOnShortfall))}
                          className="shrink-0 text-xs text-primary hover:underline"
                        >
                          use
                        </button>
                      </div>
                      <input
                        type="text"
                        value={modifyInterestNotes}
                        onChange={(e) => setModifyInterestNotes(e.target.value)}
                        placeholder="Note (optional)"
                        className="w-full rounded-md border bg-field px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Reason — auto-generated from amounts; user can override */}
              {(() => {
                const interestPart =
                  modifyApplyInterest && Number(modifyInterestAmount) > 0
                    ? ` Overdue interest of ${formatINR(Number(modifyInterestAmount))} applied on shortfall.`
                    : '';
                const autoReason = hasValidCorrect
                  ? `Customer paid ${formatINR(Number(modifyCorrectAmount))} but ${formatINR(modifyTarget.recordedAmount)} was recorded for installment ${modifyTarget.installmentLabel}.${interestPart}`
                  : '';
                const displayValue = modifyReason || autoReason;
                const isAuto = !!autoReason && !modifyReason;
                return (
                  <div className="mb-5">
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="block text-sm font-medium">Reason</label>
                      {isAuto && (
                        <span className="text-xs text-muted-foreground italic">auto-generated — edit if needed</span>
                      )}
                    </div>
                    <textarea
                      rows={2}
                      value={displayValue}
                      onChange={(e) => setModifyReason(e.target.value)}
                      placeholder="e.g. Customer paid ₹3,000 but ₹5,000 was recorded by mistake."
                      className="w-full rounded-md border bg-field px-3 py-2.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                    />
                  </div>
                );
              })()}

              <div className="flex justify-end gap-3">
                <button onClick={closeModify} className="rounded-md border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors">
                  Cancel
                </button>
                <button
                  disabled={!hasValidCorrect || correctMutation.isPending}
                  onClick={() => {
                    const interestPart =
                      modifyApplyInterest && Number(modifyInterestAmount) > 0
                        ? ` Overdue interest of ${formatINR(Number(modifyInterestAmount))} applied on shortfall.`
                        : '';
                    const autoReason = `Customer paid ${formatINR(Number(modifyCorrectAmount))} but ${formatINR(modifyTarget.recordedAmount)} was recorded for installment ${modifyTarget.installmentLabel}.${interestPart}`;
                    const interestPayload =
                      modifyApplyInterest && Number(modifyInterestAmount) > 0
                        ? {
                            amount: Number(modifyInterestAmount),
                            notes: modifyInterestNotes.trim() || undefined,
                          }
                        : undefined;
                    correctMutation.mutate(
                      {
                        paymentId: modifyTarget.paymentId,
                        correctAmount: Number(modifyCorrectAmount),
                        reason: modifyReason.trim() || autoReason,
                        applyInterest: interestPayload,
                      },
                      { onSuccess: closeModify, onError: showRefusal },
                    );
                  }}
                  className={cn(
                    'flex items-center gap-2 rounded-md bg-orange-600 px-4 py-2 text-sm font-medium text-white',
                    'hover:bg-orange-700 transition-colors',
                    'disabled:opacity-50 disabled:cursor-not-allowed',
                  )}
                >
                  {correctMutation.isPending ? (
                    <><Loader2 className="h-4 w-4 animate-spin" /> Correcting...</>
                  ) : (
                    <><Pencil className="h-4 w-4" /> Correct Payment</>
                  )}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------
/**
 * Late-penalty rate for this sale, editable in place. A change applies to
 * penalty charged from now on — charges already made keep the rate they used.
 */
function PenaltyRateRow({
  scheduleId,
  perDay,
  isDefault,
  canEdit,
}: {
  scheduleId: string;
  perDay: number;
  isDefault: boolean;
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(perDay));
  const mutation = useUpdatePenaltyPerDayMutation();
  const addToast = useToastStore((s) => s.addToast);

  const parsed = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(parsed) && parsed >= 0 && parsed <= 10000;

  const save = () => {
    if (!valid) return;
    mutation.mutate(
      { scheduleId, penaltyPerDay: Math.round(parsed * 100) / 100 },
      {
        onSuccess: () => {
          addToast({ type: 'success', message: `Late penalty set to ${formatINR(parsed)} per day` });
          setEditing(false);
        },
        onError: (err: unknown) =>
          addToast({
            type: 'error',
            message:
              (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
              'Could not update the penalty rate',
          }),
      },
    );
  };

  return (
    <div>
      <dt className="text-sm font-medium text-muted-foreground">Late penalty</dt>
      {editing ? (
        <dd className="mt-0.5 flex items-center gap-1.5">
          <span className="text-sm text-muted-foreground">₹</span>
          <input
            id="penalty-per-day"
            type="number"
            min={0}
            step="0.5"
            value={value}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save();
              // Spend the keypress here so it does not also close a layer
              // this editor happens to sit inside.
              if (e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
              }
            }}
            aria-invalid={!valid || undefined}
            aria-label="Late penalty in rupees per day"
            className="h-8 w-20 rounded-md border border-input bg-field px-2 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/25"
          />
          <span className="text-sm text-muted-foreground">/ day</span>
          <button
            type="button"
            onClick={save}
            disabled={!valid || mutation.isPending}
            className="ml-1 text-sm font-medium text-primary hover:underline disabled:opacity-50"
          >
            {mutation.isPending ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            onClick={() => {
              setValue(String(perDay));
              setEditing(false);
            }}
            className="text-sm text-muted-foreground hover:underline"
          >
            Cancel
          </button>
        </dd>
      ) : (
        <dd className="mt-0.5 flex items-center gap-2 text-sm">
          <span>
            {formatINR(perDay)} / day while any EMI is late
            {isDefault && <span className="text-muted-foreground"> (shop default)</span>}
          </span>
          {canEdit && (
            <button
              type="button"
              onClick={() => {
                setValue(String(perDay));
                setEditing(true);
              }}
              className="text-xs font-medium text-primary hover:underline"
            >
              Edit
            </button>
          )}
        </dd>
      )}
    </div>
  );
}

/** Who collects this account; anyone who may assign accounts can change it here. */
function CollectorRow({ scheduleId, collector, canAssign, onError }: {
  scheduleId: string;
  collector?: { id: string; fullName: string };
  canAssign: boolean;
  onError: (error: unknown) => void;
}) {
  const { data } = useAssignmentSummaryQuery(canAssign);
  const assign = useAssignAccountsMutation();
  if (!canAssign) return <InfoRow label="Collector" value={collector?.fullName ?? 'Not assigned'} />;
  return (
    <div>
      <dt>
        <label htmlFor="account-collector" className="text-sm font-medium text-muted-foreground">Collector</label>
      </dt>
      <dd className="mt-0.5">
        <Select
          id="account-collector"
          value={collector?.id ?? ''}
          disabled={!data || assign.isPending}
          onChange={(e) => assign.mutate({ scheduleIds: [scheduleId], collectorId: e.target.value || null }, { onError })}
        >
          <option value="">Not assigned</option>
          {data ? <CollectorOptions collectors={data.collectors} /> : collector && <option value={collector.id}>{collector.fullName}</option>}
        </Select>
      </dd>
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-sm font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm">{value}</dd>
    </div>
  );
}

const daysPastDue = (dueDate: string) =>
  Math.max(0, (Date.parse(dateInIndia()) - Date.parse(dueDate.slice(0, 10))) / 86_400_000);

const paymentModeLabel = (mode: string) =>
  mode === 'upi' ? 'UPI' : mode.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** What an EMI will owe once `payment` is undone, including what comes back to it with the payment. */
function owedAfterUndo(inst: any, payment: { id: string; amount: number | string }): number {
  const returning = [...(inst.carriedOut ?? []), ...(inst.rebatesReceived ?? [])]
    .filter((entry: any) => entry.paymentIds?.includes(payment.id))
    .reduce((sum: number, entry: any) => sum + Number(entry.amount), 0);
  return Math.max(0, Number(inst.amountDue) + returning - (Number(inst.amountPaid) - Number(payment.amount)));
}

/** How an EMI was paid: one mode by name, several with what came in each. */
function PaymentModes({ payments }: { payments: Array<{ paymentMode: string; amount: number }> }) {
  const totals = new Map<string, number>();
  for (const p of payments) totals.set(p.paymentMode, (totals.get(p.paymentMode) ?? 0) + Number(p.amount));
  if (totals.size === 1) return <>{paymentModeLabel(payments[0].paymentMode)}</>;
  return (
    <>
      {[...totals].map(([mode, amount]) => (
        <div key={mode} className="whitespace-nowrap">
          {paymentModeLabel(mode)} {formatINR(amount)}
        </div>
      ))}
    </>
  );
}

/**
 * Why an EMI's amount differs from what was planned at sale time: a short
 * payment spread onto it (or off it), penalty charged, early deduction given.
 */
function AmountDueReasons({ inst }: { inst: any }) {
  const planned = inst.plannedAmount != null ? Number(inst.plannedAmount) : null;
  const lines: Array<{ text: string; tone: 'up' | 'down' }> = [];
  const carriedOutTotal = (inst.carriedOut ?? []).reduce((s: number, c: any) => s + Number(c.amount), 0);
  if (carriedOutTotal > 0) {
    const targets = (inst.carriedOut ?? []).map((c: any) => c.toInstallment.installmentNumber as number);
    const range = targets.length === 1 ? `#${targets[0]}` : `#${Math.min(...targets)}–#${Math.max(...targets)}`;
    lines.push({ text: `−${formatINR(carriedOutTotal)} short, spread to ${range}`, tone: 'down' });
  }
  for (const c of inst.carriedIn ?? []) {
    lines.push({ text: `+${formatINR(Number(c.amount))} short from #${c.fromInstallment.installmentNumber}`, tone: 'up' });
  }
  const penalty = (inst.interestApplications ?? []).reduce((s: number, a: any) => s + Number(a.appliedAmount), 0);
  if (penalty > 0) lines.push({ text: `+${formatINR(penalty)} late penalty`, tone: 'up' });
  for (const r of inst.rebatesReceived ?? []) {
    const settled = r.notes?.startsWith('Interest waived');
    lines.push({
      text: `−${formatINR(Number(r.amount))} ${settled ? 'interest waived (final settlement)' : 'early-payment deduction'}`,
      tone: 'down',
    });
  }

  if (planned === null || (lines.length === 0 && Math.abs(planned - Number(inst.amountDue)) < 0.005)) return null;
  return (
    <div className="mt-0.5 space-y-0.5 text-[11px] font-normal leading-tight">
      <p className="text-muted-foreground">planned {formatINR(planned)}</p>
      {lines.map((l) => (
        <p key={l.text} className={l.tone === 'up' ? 'text-warning' : 'text-primary'}>
          {l.text}
        </p>
      ))}
    </div>
  );
}
