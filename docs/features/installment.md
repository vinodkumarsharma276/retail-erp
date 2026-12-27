# Installment

## Purpose and scope

Collect a shop's in-house self-finance receivables through independent EMI balances, payments,
promises, discretionary penalties and audit history. Web left rail **Installments** opens
`/installments`; account detail is `/installments/:scheduleId`.
[Sales](sales.md) creates the account; [Customers](customers.md) supplies identity/reliability;
[Employees](employees.md) explains collector profiles versus user assignments.
Company-finance receivables and partial-with-promise sales are separate sales workflows.

The original 741-line redistribution reference is preserved in
[legacy installment redistribution](../legacy/installment-redistribution.md), not discarded.
It is historical evidence, not the current contract. Read
[ADR-0001, including its amendments](../adr/0001-per-emi-overdue-installment-model.md) and its
[executed implementation plan](../adr/0001-implementation-plan.md) with the source caveats below.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented; every change to an account runs in the engine | [Routes](../../apps/api/src/modules/installments/installments.routes.ts), [current engine](../../apps/api/src/modules/installments/installments.engine.ts), [service](../../apps/api/src/modules/installments/installments.service.ts), [promises](../../apps/api/src/modules/promises/promises.service.ts). |
| Web | Implemented collection/account UI and collector assignment; final settlement has no screen | [List](../../apps/web/src/pages/installments/InstallmentListPage.tsx), [assign collectors](../../apps/web/src/pages/installments/AssignCollectorsTab.tsx), [detail](../../apps/web/src/pages/installments/InstallmentDetailPage.tsx), [payment dialog](../../apps/web/src/components/RecordPaymentDialog.tsx). |
| Flutter | Planned; no implementation now | New app for all authorized tenant roles, staged toward eventual authorized web parity. Existing Expo employee collection app is legacy, not Flutter delivery. |

Reviewed **2026-11-10** by source inspection of current working-tree files; **not runtime-certified**.
API execution is authoritative where comments, ADR prose or legacy screens disagree.

## Business rules and invariants

- **Per-EMI model:** normal payment does not absorb a missed EMI into the next month or move due
  dates. Current engine acts on primary, nonclosed rows. Historical reschedule/sub-row fields remain
  for legacy data. `plannedAmount` retains original scheduled amount; `amountDue` can change through
  explicit penalty, rebate or shortfall carry. It is not globally immutable in the amended model.
- Creation uses shared [calculateEMI](../../packages/shared-utils/src/emi-calculator.ts):
  principal = selling price − down payment; total interest = principal × monthly rate × tenure;
  payable = principal + interest + file charge. EMI is whole-rupee rounded.
  **Actual date behavior:** calculator starts from current time plus month increments, not the sale
  date; each EMI has the same rounded amount with no last-row reconciliation in this function.
  Do not describe this as reducing-balance interest or claim totals always sum exactly.
- [Allocator](../../apps/api/src/modules/installments/installments.allocator.ts) fills oldest
  unpaid due date first, including future EMIs once older balances clear. `explicitInstallmentId`
  deliberately moves one chosen EMI first; remaining money then continues oldest-first.
  The URL's installment ID opens an account; by itself it does not force payment to that row.
  One cash receipt may create several `InstallmentPayment` allocation rows.
- **Split payments:** `paymentBreakdown` (up to 3 modes) is stored as one `InstallmentPayment` row
  per EMI **and mode**, filling EMIs in the order the modes were entered, so each mode's rows add
  up to what came in. The parts must equal the payment to the paisa; otherwise the whole payment is
  refused (400, "The payment modes add up to …"). Surplus credit has no payment row, so its modes
  are kept in the `credit_added` roll-log metadata (`parts`). Each part can be corrected or undone
  on its own; undoing either part returns a spread shortfall or an early-payment deduction.
- **Shortfall exception:** for a due/today-or-earlier EMI touched by this payment and left short,
  default `shortfall=spread` reduces that source's `amountDue`, marks it paid and adds the
  shortfall to later-numbered unpaid EMIs. Equal whole-rupee shares go to targets; odd rupees/paise
  go to the first target. Each move is an `InstallmentCarryForward` with payment IDs and roll-log
  evidence. Without later unpaid rows, the shortfall stays owed. Future/not-yet-due partial rows
  are not automatically spread by this branch.
- With a payment promise, omitted shortfall mode defaults to `keep`; explicit `keep` also leaves
  the balance on the source. Payment plus promise is atomic. Invalid promise means no payment,
  penalty or carry from that transaction survives.
- **Credit:** surplus beyond **all** current row balances increments schedule `creditBalance`. Its
  history is in the roll log: `credit_added` (modes and the payments it came with), `credit_used`
  (became a payment), `credit_returned` and `credit_removed`; `loadCredits` works out what is left.
  Undoing a payment also removes the credit it left; if that credit was used since, the undo is
  refused until that use is undone. A payment that left credit cannot be lowered with Modify: undo
  it and record it again. Only final settlement uses credit. A new EMI payment does not consume it
  automatically and there is no refund action. A fully paid account rejects another payment.
- **The sale follows its EMIs.** Every payment, undo, move, correction, penalty change and
  settlement ends with `syncScheduleAndSale` in the same transaction: account status and
  `sale.completedAt` come from what the EMIs still owe. An EMI sale's `pendingAmount` is always 0,
  because a pending amount would offer a second, unconnected way to pay. Reading an account or a
  list may refresh stored EMI statuses but never changes the sale.
- **One change at a time per account:** each change locks the schedule row first and reads after
  that, so two payments sent together are both counted.
- **Today** is the shops' calendar day, whatever timezone the server or PC uses:
  [businessToday](../../apps/api/src/utils/business-date.ts) (`SCHEDULER_TZ`, default Asia/Kolkata) for
  lists, statuses, default payment/settlement dates, penalty days, promise checks, the nightly
  promise job and roll-log dates. The screens use `dateInIndia` from shared-utils, which that helper
  is built on. Dates are stored and compared as UTC midnight of that day.
- [Status derivation](../../apps/api/src/modules/installments/installments.derivations.ts) uses
  date-only days: nonpositive remaining → paid; otherwise any paid amount → partially paid;
  otherwise past/today/future → overdue/due_today/upcoming. Thus partially paid can also be late;
  status alone is not a days-past-due calculation. Stored statuses are not universally refreshed
  by a daily rollover job.
- **Late penalty is opt-in, flat ₹/day per sale**, default ₹2 via tenant
  `settings.installment.defaultPenaltyPerDay`; nullable sale `penaltyPerDay` overrides, including zero.
  Clock starts after oldest unpaid due date, not once per overdue EMI; `chargedThrough` prevents
  repeated days across active applications (legacy entries use applied day). Reading a preview
  never charges anything. Payment `applyPenalty=true` computes the amount on the server and
  adds it to the first receiving EMI. Sale rate updates allow 0–10,000.
- **Early-payment deduction is opt-in:** default threshold 30 days; share of original sale interest
  (`totalInterest / numInstallments`), no interest means no rebate. Older unpaid EMI blocks it;
  a live rebate for that source EMI blocks a second. Source EMI must be paid in full in the same
  transaction. Deduction reduces the **last unpaid EMI first**, spilling backward if necessary,
  never below zero; `InstallmentRebate` links the source and payment IDs.
- Standalone legacy-compatible apply-interest accepts an explicit positive amount with a separate
  permission. It is not automatic flat-penalty charging and must not be confused with monthly
  percentage suggestion helpers still present in the service/derivations.
- **Promises:** separate `InstallmentPromise`, not generated EMI sub-rows. Required schedule,
  customer, unpaid covered EMI IDs, positive amount, today-or-later promise date.
  Covered EMIs must belong to that customer/account; amount cannot exceed their outstanding
  balance by more than ₹0.50. An overlapping pending promise is marked `replaced` as a whole,
  retaining history. Pending promises can be cancelled as mistakes, not deleted.
- Register labels are `N.k` per covered EMI, ordered by creation; a multi-EMI promise has multiple
  labels. Cancelled promises take no number; replaced promises remain numbered and are not broken.
- **Call list** (ADR-0001 amendment of 2026-12-27, pending the owner's confirmation): `/call-list` returns one row per active
  account with due-today, promise-due, broken-promise or uncovered-overdue reasons.
  Overdue EMIs covered by a later pending promise are **snoozed** into `snoozed` (“Waiting on a
  promise”); another EMI due today still produces a call. Promise due day restores the call;
  afterward unkept promises can appear broken. The independent all-overdue data remains visible.
  Do not repeat the historical blanket statement “promises never suppress calls” as current behavior.
- [Resolver job](../../apps/api/src/jobs/resolve-promises.job.ts) resolves only pending promises
  whose promised date has passed: sums covered payment rows created since promise creation and
  paid on/before its date; full → kept, some → partially_kept, none → broken. Late payments do not
  keep it. Job is tenant-filtered. Daily scheduler runs only with `ENABLE_SCHEDULER=true`
  (default 01:00 Asia/Kolkata); no automatic penalty/redistribution. Compatibility
  `runDailyRollover` is a no-op, not an overdue-status refresh.
- **Undo** deletes one payment row, restores its EMI and takes back everything linked to it: spread
  shortfall, deduction, settlement waiver and credit. If a later EMI has already been paid including
  a carried share, undo is refused (400) with nothing changed: undo that payment first.
  Penalty rollback is separate and cannot lower due below paid amount. Revert does not promise
  to cancel/recompute earlier promise outcomes or reverse all rows from one receipt.
- **Correct ("Modify")** runs in the current engine (`correctPayment`). It lowers one payment to a
  positive smaller amount; the EMI's other payments stay and the difference is owed again **on the
  same EMI**. It never raises other EMIs' share or creates a new EMI. A shortfall spread earlier
  stays spread. A live early-payment deduction earned by that EMI is taken back while anything is
  owed on it. Optional interest is added to the same EMI, which must be overdue and still owing.
  If a moved payment left the EMI holding more than its amount, that excess is used up first (it
  was never credited elsewhere). The account is reopened when money becomes owed.
- **Move** (`movePayment`, same account only) takes the payment off its EMI like an undo, then
  records it again starting at the chosen EMI. What that EMI does not need goes to the oldest unpaid
  EMI (possibly the one it came from), and only then to credit. A balance left on an EMI stays
  there. The payment keeps its ID, mode, reference, notes and original collector; the roll log says
  who moved it. Credit the payment had left stays. The chosen EMI must still owe money.
- **Collectors:** an account has at most one collector, a **User** in `EmployeeCollectionAssignment`
  (unique `schedule_id`, so also when two people assign at once: the last one to finish wins). New
  sales start not assigned. Taking an account away sets `isActive` false. Each change is written to
  the roll log (`collector_assigned`, `collector_removed`). An assignment counts only while the
  person is switched on, has the account's shop and may record payments; otherwise the account
  shows as **not assigned**, naming who had it, and counts again if they return before it is given
  to someone else ([installments.assignments.ts](../../apps/api/src/modules/installments/installments.assignments.ts)).
  A sale edit that rebuilds the schedule keeps the collector.
- **Final settlement** (API only; the owner removed the sale-page card) closes the account without
  the remaining interest. Each unpaid EMI is owed **as it stands**, so part payments, carried
  shortfalls, deductions and charged penalty all count, minus its share of the sale's interest
  (`totalInterest / numInstallments`, never below zero). Interest is waived on overdue EMIs too, as
  before. Credit is used first and becomes a payment in the mode and on the day it was received.
  The waiver is an `InstallmentRebate` linked to every payment of the account, so undoing any of
  them brings all waived interest back; Modify and Move are refused until then. An expected amount
  more than ₹1 off the live quote is rejected.

## Access, tenancy, and shop scope

Feature `installments` gates both `/api/v1/installments` and `/api/v1/promises`.
Usable permissions follow [access.ts](../../packages/shared-types/src/access.ts): role/user grants,
user denies, feature switches and recursive prerequisites, not the route comments' role labels.
Sanitized sales viewers (`sales.view_sanitized` without `sales.view_real`) lose installment
permissions; a field collector with no sales-view access can retain authorized collection access.

- List/call-list/paid-range: `installments.list`; overdue: `.tab.all_overdue`;
  scheduled today/date/range: `.tab.todays_scheduled`; search: `.tab.search`;
  detail/settlement quote/accrual: `.detail`; timeline/roll-log: `.payment_timeline`.
- Payment and preview: `.record_payment`; revert/move/correct and promise cancel:
  `.revert_payment`; explicit interest apply and penalty-rate edit: `.interest.apply`;
  interest rollback: `.interest.rollback`; final settlement: `.final_settlement`;
  assigning accounts: `.assign_to_employee` (needs `.view_all_accounts`).
- Promise create uses `.record_payment`; list accepts either `.detail` or `.list`.
  No separate promise permission or role-only gate is registered.
- Read lists pass selected-shop or accessible `shopIds` through the sale relation.
- **Collectors see and act on only their own accounts.** Anyone who can open installments
  (`.list` or `.detail`) but lacks `installments.view_all_accounts` is limited to accounts assigned
  to them (`seesOnlyAssignedAccounts` in the shared rulebook). The permission decides, never the
  role name, so personal grants and denies count. By default only `employee` and `vn`'s
  `collector` lack it; a **new custom role with installment access is limited until it is ticked**.
  The limit covers every list, search, every by-ID route, payments, promises, customer
  reliability/history, the dashboard's overdue table and installment totals, the EMI account on
  sale screens, and bank matching suggestions. New code that reads installment data must use
  `accountScope` (lists), `accountsInView` (by ID) or `assignedTo`.
  `employeeId` on the scheduled lists narrows them further; it never widens a collector's view.
- What a sale itself says (its EMI terms) follows the sales permissions, not assignments; the two
  collector roles have no sales permissions. The customer list likewise follows customer permissions.
- **By ID:** every route naming an account, EMI, payment, penalty charge or promise returns 404
  outside the shop in view, or for an account not assigned to a collector ([installments.access.ts](../../apps/api/src/modules/installments/installments.access.ts),
  built on the shared `requireInView`). Creating a promise checks the account in the body, and the
  promise list follows the same rule.
- [Tenant Prisma](../../apps/api/src/config/database.ts) and explicit engine/promise tenant filters
  protect tenant boundaries.
- [Field filtering](../../apps/api/src/middleware/field-access.ts) strips `interestRate`/`effectiveRate`
  on the installment prefix without `.view_interest_rate`. It does not generally strip all finance
  amounts or guarantor contacts there, nor does the customer phone-prefix rule apply to this prefix.
  UI/contact permission names are not evidence of full server field filtering.
- A payment (`applyPenalty`, `applyInterest`), move (`applyInterestOnTarget`) or correction
  (`applyInterest`) that carries a charge also needs `.interest.apply`; without it the whole request
  is refused (403). The screens hide those options from people who lack it.

## User workflows

1. Create an authorized self-finance sale, then open its installment account or collection list.
2. Use Today's Calls to call due/promised/overdue accounts; inspect “Waiting on a promise” and
   All Overdue separately. A promise does not move an EMI date or clear its debt.
3. Open payment preview, choose payment date and optionally a first target EMI; inspect outstanding,
   planned/carry differences and discretionary adjustments before recording money.
4. Pay full or partial. Choose spread versus keep for an eligible shortfall; optionally save the
   remaining-balance promise in the same transaction. To record no money, use separate promise
   creation rather than rejected `scenario=reschedule`.
5. View promise labels/history, payments and roll log. Replace a pending promise with a new date
   or cancel a mistaken pending one with the required correction permission.
6. Give accounts to collectors under **Assign Collectors**: filter by zone, collector or "Not assigned",
   or search by name, phone, ledger number or area; tick accounts (or select all that match) and
   assign, move or remove them. One account can also be changed on its own page. The tab's number is
   how many open accounts nobody has.
7. Correct mistakes through permitted revert/move/correct actions. Review dependent carry/rebate
   effects first; a failed dependent revert requires unwinding target payment, not a blind retry.
   The screen shows the reason when an action is refused.

## API contracts and data

Prefix `/api/v1/installments` unless noted. JSON uses success/error envelopes; schedule list is
paginated. Decimal money often serializes as strings; payment preview uses numeric amounts.

| Method and suffix | Current behavior |
|---|---|
| `GET /` | Schedule page (`page`, `pageSize`, `status`). |
| `GET /call-list` | `date=YYYY-MM-DD`, optional zone; rows, snoozed accounts and totals. |
| `GET /overdue` | Overdue items, optional zone. |
| `GET /collections/today`, `/collections/date/:date` | Scheduled collection object with `collections`/legacy note context; optional employee/zone. |
| `GET /collections/range` | Date range, optional employee/zone; defaults from two weeks ago through today. |
| `GET /collections/paid-range` | Paid date-range view, optional zone; `installments.list`. |
| `GET /search` | `q`, `filterBy`: ledger, sale number, phone/name or all; web starts from two characters. |
| `GET /assignments` | Open accounts with collector; page, `collector` (user ID or `none`), `zone`, `q`. |
| `GET /assignments/summary` | Open and not-assigned counts, and who can collect in the shops in view with how many each has. |
| `POST /assignments` | `{ scheduleIds (1–500), collectorId or null }`; all or none. 404 for an account outside the view, 400 when the person cannot collect in one of the shops. Returns `changed`. |
| `GET /my-accounts` | `{ onlyAssigned, here, otherShops }`: how many open accounts are assigned to the caller. |
| `GET /:scheduleId` | Reshaped schedule/installments/sale/customer/product/guarantor/shop/assignments; active carry/rebate/interest explanations. |
| `GET /:scheduleId/timeline`, `/:scheduleId/roll-log` | Payment/history views, including legacy events. |
| `GET /:installmentId/payment-preview` | Optional payment date and `targetInstallmentId`; read-only outstanding, carry, penalty and rebate eligibility. |
| `POST /:installmentId/pay` | Positive `amount` or `amountPaid`, required mode; optional `paymentBreakdown` (`[{mode, amount}]`, max 3, must equal the amount), date/reference/notes/explicit target, adjustment flags, shortfall and promise; 201. |
| `POST /payments/:paymentId/revert` | Required `reason` (max 500). 400 when a later payment depends on it. |
| `POST /payments/:paymentId/move` | Target UUID, required reason, optional date/interest. Returns source/target IDs, `amountMoved`, `paymentIds`, `creditAdded`. |
| `POST /payments/:paymentId/correct` | Positive lower `correctAmount`, reason, optional interest; current engine. Returns `installmentId`, `originalAmount`, `correctAmount`, `shortfall`. |
| `PATCH /schedules/:scheduleId/penalty-per-day` | Numeric `penaltyPerDay` 0–10,000. |
| `GET /schedules/:scheduleId/settlement-quote`, `POST /schedules/:scheduleId/final-settlement` | Quote: `unpaidCount`, `outstanding`, `waivedInterest`, `creditUsed`, `finalSettlement`. Settlement takes mode, optional date/reference/notes and `expectedAmount`; returns `quote` and `paymentIds`. |
| `GET /schedules/:scheduleId/interest-accrual` | Per-row active applications and flat per-sale uncharged penalty reported once on the oldest unpaid primary row. |
| `POST /:installmentId/apply-interest` | Explicit positive amount, optional notes. |
| `POST /interest-applications/:applicationId/rollback` | Required reason; refuses rollback below paid balance. |
| `POST /api/v1/promises` | Validated schedule/customer/covered UUIDs, date, amount and optional ≤500-character notes; 201. |
| `GET /api/v1/promises` | Optional schedule/customer/status, within the shops in view; stable labels computed before status filtering. |
| `DELETE /api/v1/promises/:id` | Cancels pending promise with optional reason; retains history. |

[Payment validation](../../apps/api/src/modules/installments/installments.validation.ts) accepts six
modes: cash, cards, UPI, bank transfer, cheque; date strings match `YYYY-MM-DD`.
`scenario=reschedule` is explicitly rejected; `partial_reschedule + newDate` is translated to a
payment promise for older clients. Positive amount is mandatory, so separate promise is the
no-payment path. Unknown body keys are stripped, so every new field must be declared there.
When `paymentBreakdown` is present it replaces `paymentMode`.
There is no rollover, reschedule, undo-reschedule or assignment route. The old code for them was
removed on 2026-12-27; the `installments.reschedule_*` permission keys remain in the catalog, unused.

Models: `InstallmentSchedule`, `Installment`, `InstallmentPayment`,
`InstallmentInterestApplication`, `InstallmentCarryForward`, `InstallmentRebate`,
`InstallmentPromise`, `InstallmentRollLog`, `EmployeeCollectionAssignment`.
Assignments reference User IDs, not personnel Employee IDs.
Reliability endpoints live under [Customers](customers.md), with different lifetime and
promise-risk semantics.

## Web behavior

[App routes](../../apps/web/src/App.tsx) guard list and detail independently.
Tabs are **Today's Calls**, **Scheduled**, **All Overdue**, **Paid**, **Search Installment**,
filtered by their usable permissions. URL tab/date state, zone filters, date ranges and totals
support collection work. Search covers ledger/sale number and customer phone/name.
[CallListTab](../../apps/web/src/pages/installments/CallListTab.tsx) displays snoozed promises separately.

Account detail shows current EMI rows, original/planned versus carry differences, payment records,
promise labels/history, timeline and correction dialogs, plus a permitted penalty-rate edit.
[RecordPaymentDialog](../../apps/web/src/components/RecordPaymentDialog.tsx) previews oldest-first
allocation, chosen first EMI, shortfall spread, rest-on-date promise, optional penalty/rebate and
split-mode input (the parts must match the amount exactly before it can be saved). The Mode column
shows every mode with its amount when an EMI was paid in more than one. Undo and Modify start from
the newest payment (the API returns them newest first); Modify lets the user pick another payment
when the EMI has several, and shows what will be paid and owed afterwards.
The Undo dialog says what the EMI will owe afterwards and what else is undone; its Move option lists
only EMIs that still owe money. Credit is shown in the sale summary when there is any.
`FinalSettlementCard` and its hooks exist but no page uses them, by the owner's earlier decision.

A collector sees a line saying how many accounts are assigned to them, or a message explaining that
none are in this shop (and how many are in their other shops) instead of empty lists. The Assign
Collectors table has no tick boxes on a phone; change one account at a time from its page there.

## Mobile behavior and differences

Legacy Expo has collections list/detail, record-payment and profile routes.
[Collection hooks](../../apps/mobile/src/hooks/useCollections.ts) call scheduled collection,
schedule detail and payment endpoints. [PaymentForm](../../apps/mobile/src/components/PaymentForm.tsx)
reads server preview, has full/partial tabs, cash/UPI/card modes and opt-in penalty/rebate.
Its partial form currently does **not** send its promise date: it posts a plain payment with no
promise, so default shortfall spread may apply. It lacks current web promise/correction parity.

NEW Flutter is planned for all authorized tenant roles, not employee-only: staged delivery of
calls/scheduled/overdue/paid/search, account/promise history, authorized payment/adjustments,
correction and linked customer/sale workflows, eventually authorized web parity.
No implementation now. Offline writes, retry/idempotency and reconciliation strategy, notifications,
background sync and device PII retention are open decisions; none is implied by Expo or PWA code.

## Dependencies and cross-feature effects

- [Sales](sales.md) creates self-finance schedules and blocks term regeneration once payments,
  penalties, rebates or promises exist. Metadata/rate edits preserve existing account activity.
- [Customers](customers.md) exposes both legacy lifetime score and promise-risk metrics. Its
  embedded sales and history follow the restricted sales view for sanitized users since 2026-12-27
  (they were a disclosure gap before); no other prefix may show those users installment data.
- [Employees](employees.md) distinguishes personnel records from User assignment/collector IDs;
  creating an employee profile assigns nothing.
- [Customers](customers.md), [Dashboard](dashboard.md), [Sales](sales.md) and
  [bank matching](bank-overview.md) apply the collector limit through
  [installments.access.ts](../../apps/api/src/modules/installments/installments.access.ts).
- Shared access, [installment types/settings](../../packages/shared-types/src/installment.types.ts),
  calculator, field stripping and tenant/shop middleware affect API, web and future Flutter together.
- Scheduler deployment/configuration determines when pending promise outcomes materialize; no
  runtime scheduler execution was established by this review.

## Code and source references

- API [registration](../../apps/api/src/app.ts),
  [routes](../../apps/api/src/modules/installments/installments.routes.ts),
  [controller](../../apps/api/src/modules/installments/installments.controller.ts),
  [validation](../../apps/api/src/modules/installments/installments.validation.ts),
  [engine](../../apps/api/src/modules/installments/installments.engine.ts),
  [allocator](../../apps/api/src/modules/installments/installments.allocator.ts),
  [derivations](../../apps/api/src/modules/installments/installments.derivations.ts),
  [service](../../apps/api/src/modules/installments/installments.service.ts) (reads),
  [access checks](../../apps/api/src/modules/installments/installments.access.ts),
  [collector assignment](../../apps/api/src/modules/installments/installments.assignments.ts),
  [status sync](../../apps/api/src/modules/installments/installments.rules.ts).
- Promise [routes](../../apps/api/src/modules/promises/promises.routes.ts),
  [controller](../../apps/api/src/modules/promises/promises.controller.ts),
  [service](../../apps/api/src/modules/promises/promises.service.ts),
  [validation](../../apps/api/src/modules/promises/promises.validation.ts).
- [Scheduler](../../apps/api/src/jobs/installments-scheduler.ts),
  [resolver](../../apps/api/src/jobs/resolve-promises.job.ts),
  [schema](../../apps/api/prisma/schema.prisma),
  [shared calculator](../../packages/shared-utils/src/emi-calculator.ts).
- Web [hooks](../../apps/web/src/hooks/useInstallments.ts),
  [assignment hooks](../../apps/web/src/hooks/useCollectorAssignments.ts), list/detail/dialog links above;
  customer [risk computation](../../apps/api/src/modules/customers/customers.reliability.ts).
- Tests: [allocator](../../apps/api/tests/unit/allocator.test.ts),
  [penalty rules](../../apps/api/tests/unit/penalty-rules.test.ts),
  [access](../../apps/api/tests/unit/access-rules.test.ts),
  [promises](../../apps/api/tests/integration/promises.test.ts),
  [call-list/preview](../../apps/api/tests/integration/call-list.test.ts),
  [recording/undoing payments](../../apps/api/tests/integration/payments.test.ts),
  [corrections and split modes over HTTP](../../apps/api/tests/integration/installment-corrections.test.ts),
  [move, undo, settlement, sale status and access over HTTP](../../apps/api/tests/integration/installment-accounts.test.ts),
  [collectors and assignment](../../apps/api/tests/integration/installment-collectors.test.ts),
  [late-night dates and penalty permission](../../apps/api/tests/integration/installment-dates-and-charges.test.ts),
  [calendar day](../../apps/api/tests/unit/business-date.test.ts).
- [ADR/amendments](../adr/0001-per-emi-overdue-installment-model.md),
  [historical implementation plan](../adr/0001-implementation-plan.md),
  [preserved redistribution reference](../legacy/installment-redistribution.md).

## Verification and acceptance

2026-12-27: the commands below and the full API suite passed; the installment tests also passed with
the computer set to India, UTC and Los Angeles time. Splitting, Modify, Move, Undo of an
overpayment, the sale page's status and the result of a settlement (made through the API) were also
checked in a browser with made-up data. Assigning, moving, a switched-off collector and a collector's
own view were checked the same way on a desktop-sized page, not on a phone. The rest of this document is source inspection only.

```text
npm run test --workspace=apps/api -- tests/unit/allocator.test.ts tests/unit/penalty-rules.test.ts tests/unit/access-rules.test.ts
npm run test --workspace=apps/api -- tests/integration/promises.test.ts tests/integration/call-list.test.ts tests/integration/payments.test.ts tests/integration/installment-corrections.test.ts tests/integration/installment-accounts.test.ts tests/integration/installment-collectors.test.ts tests/integration/installment-dates-and-charges.test.ts tests/unit/business-date.test.ts
```

Integration commands require PostgreSQL and the isolated test database. Acceptance should cover:
- Oldest-first versus chosen-first multi-EMI allocation; zero/negative/no-balance rejection;
  surplus accounting and rounding/month-end dates.
- Due short payment spreads with exact remainder/carry evidence; explicit keep/promise and last
  EMI retain debt; future partial EMI does not spread unexpectedly.
- Preview is read-only; penalty is once per sale/day coverage; zero override; optional early
  rebate requires full/early source payment and reverses correctly.
- Invalid atomic promise rolls back payment; overlapping replacements, cancellation labels,
  multiple covered EMIs and on-time/late resolver classification.
- Actual snoozed call behavior versus all-overdue visibility; another EMI becoming due restores
  calls even while older debt has a promise; disabled scheduler leaves pending outcomes.
- Revert dependencies, credit through undo/move/settlement, correction versus current carry/rebate
  data, settlement of part-paid, carried, deducted and penalised EMIs, and stale quote rejection.
- Feature/user denies, sanitized-viewer prohibition, collector access without sales access,
  tenant boundaries, inaccessible shop/assignment IDs and field leakage on every response prefix.
- Split modes across EMIs and into credit; mismatched parts refused; a correction keeps other payments.
- The sale changes with its EMIs and never by reading.
- A collector: only assigned accounts in every list and by ID; refused at once after reassignment.

## Known gaps and next work

Confirmed source discrepancies needing coordinated decisions/fixes:
- The owner still has to confirm two choices made without them: the call-list rule (ADR-0001
  amendment) and where the extra of a moved payment goes.
- Credit is not used by a later EMI payment, and there is no refund action.
- Modify is offered only on a paid EMI. Undo, Move and Modify do not re-judge promises already marked
  kept.
- Move and Modify suggest overdue interest from the loan's monthly rate, not the flat ₹/day penalty.
- Accounts are assigned by hand; a new sale is not given to anyone automatically and nobody is
  notified. There are no routes or maps.
- Permissions are cached for up to 60 seconds, so a role edited by a script applies within a minute.
- Permission-based field redaction is incomplete.
- The screens always use India's date; a different `SCHEDULER_TZ` changes only the API.
- Schedule dates and rounding at sale creation belong to [Sales](sales.md).
- Expo partial-payment promise omission is known; new Flutter planning must use current contracts,
  not copy legacy inputs. No Flutter delivery or runtime certification is claimed.

## Decisions and review checkpoint

2026-12-27 (collectors): the owner decided that collectors see "Only accounts assign to them"
(assigned to them). This replaces the earlier rule that a custom Collector role saw the whole shop.
Choices made without asking:
- A permission decides, not a role name. Migration `20261227170100_view_all_accounts_permission` gives
  `installments.view_all_accounts` to every role (and person with a personal grant) that could open
  installments, except roles coded `employee` and `collector`.
- Owner and Admin can assign, as `installments.assign_to_employee` already said; Accountant cannot
  until given that permission.
- Anyone who may record payments in the shop can be given accounts; collectors are listed first.
- A collector who leaves is not silently replaced: their accounts show as not assigned.
- Migration `20261227170000_one_collector_per_account` keeps the newest active row if an account had
  several.

2026-12-27 (remaining bugs from the first review; the owner asked for everything to be fixed without
questions, so these are the chats' choices):
- Extra from a moved payment goes to the oldest unpaid EMI, then credit (chosen by the coordinating
  chat, **not confirmed by the owner**). The call-list rule keeps the app's behaviour (same status).
- Undoing any part of an overpayment removes all the credit that came with it, matching how spread
  shortfalls and deductions already behaved.
- A settlement charges what each EMI really owes instead of a fixed principal share. Before, part
  payments, carried shortfalls, deductions, penalties and credit were ignored. A penalty the
  collector charged stays owed.
- Credit history lives in the roll log, so no table or migration was added.
- Scheduled and overdue lists compared local midnight with UTC dates, so on a computer set to India
  time "today" showed yesterday's EMIs; settlement dates could slip a day the same way. Fixed.
- About 3,000 lines that no route reached (old payment, undo, reschedule and redistribution code)
  were deleted; `computeSettlementQuote` and `computeAccruedInterest` left shared-utils with them.

2026-12-27 (correction and split fixes; options chosen by the Installment chat because the owner
asked for the fixes without questions):
- A corrected payment's missing money stays on the same EMI instead of raising later ones. The old
  code overwrote the EMI's paid total with the corrected payment, losing its other payments, and
  in one case charged later EMIs for money that was never credited.
- Split payments use one row per mode; no column or migration was added. Mismatched parts are
  refused rather than adjusted (the web dialog used to absorb up to ₹0.50 silently).
- No stored data was changed. The local development database had no installment payments, so no
  earlier split payment is known to be affected.

2026-11-14 (type cleanup for CI, [deployment and release](deployment-and-release.md)): the
"undo reschedule" eligibility check counted interest applications by a `createdAt` column that
`InstallmentInterestApplication` does not have (the query threw); it now uses `appliedAt`.
Other edits in `installments.service.ts` were type-only (`tenantStamped(...)` returns its input).

Checkpoint **2026-11-10**: source-reviewed API behavior is the contract described here.
ADR-0001's later flat-penalty/shortfall/rebate amendments override its original monthly/no-spread
rules; remaining ADR/code conflicts are explicitly open above. The full old redistribution text
is retained under `docs/legacy`, including statements now superseded, with an added historical banner.
Flutter is approved direction for all authorized roles and eventual parity, not implementation.
Coordinator owns `docs/features/checkpoints.json`; this task does not edit inventory or hashes.
