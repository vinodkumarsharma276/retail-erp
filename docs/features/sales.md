# Sales

## Purpose and scope

Record a serialized product's sale, payment terms, customer and physical-register ledger number.
The web left rail is **Sales**: `/sales`, `/sales/new`, `/sales/:id`,
`/sales/:id/edit` and `/sales/scan-register`. In-house EMI collection belongs to
[Installment](installment.md); customer identity belongs to [Customers](customers.md).
Company-finance receivables are not in-house installment schedules.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented | [Routes](../../apps/api/src/modules/sales/sales.routes.ts), [service](../../apps/api/src/modules/sales/sales.service.ts); four sale types, editing, approval and receivable updates. |
| Web | Implemented | [List](../../apps/web/src/pages/sales/SaleListPage.tsx), [form](../../apps/web/src/pages/sales/SaleCreatePage.tsx), [detail](../../apps/web/src/pages/sales/SaleDetailPage.tsx), [register scan](../../apps/web/src/pages/sales/RegisterScanPage.tsx). |
| Flutter | Planned; no implementation delivered here | New app for all authorized tenant roles, staged toward authorized web parity. Existing Expo collection code is legacy, not Flutter delivery. |

Source-reviewed **2026-11-10**; the behavior marked 2026-12-27 below is covered by API tests and
was checked in a browser with made-up data. Current executable API behavior takes precedence over
historical documentation.

## Business rules and invariants

- Types are `full_payment`, `partial_with_promise`, `self_finance` and `company_finance`.
  A sale references one product, an existing customer and a required manual `ledgerNumber`.
  Creation checks that the product is in stock and belongs to the selected shop; customer and
  guarantor existence checks are tenant-wide, supporting repeat customers from another shop.
- **Dual recording is specifically for self-finance**, not every sale. One transaction creates
  `SaleRecord`, its same-ID `SaleRecordSanitized` cash/full-payment copy when self-finance,
  product sold status, product audit entry and, for self-finance, schedule/EMIs.
  Other sale types have one real record. Do not copy the older “every sale is dual-written” claim.
- List/detail select the restricted projection when the caller lacks effective `sales.view_real`,
  irrespective of role name. [Public projection](../../apps/api/src/modules/sales/sales.public-view.ts)
  makes self-finance look like cash full payment: no EMI terms, guarantor, interest or revealing
  notes; split breakdown becomes null. Other sale types remain their actual types, including
  company-finance and partial balances. Restricted full-payment filtering includes self-finance;
  self-finance filtering returns none; records are counted once.
- Selling price is GST-inclusive and is also `totalAmount`; GST is extracted as
  `round(price × rate / (100 + rate))`. Discount is stored separately, not deducted again from
  that total. Purchase-price/input-GST snapshots support profit calculations.
- **Sale numbers** are `SALE-<shop>-<sale date>-<n>`, counted per shop and sale date
  (`nextSaleNumber` in [id-generator](../../apps/api/src/utils/id-generator.ts), also used by
  transfers), so a backdated sale continues its own day.
- **Payment terms** (`assertPaymentTerms`): the down payment cannot exceed the price, and must be
  below it for self-finance; split modes must add up exactly to what is paid (the price for a full
  payment, otherwise the down payment, or the amount of a balance receipt). On an edit, figures
  left untouched are not re-questioned: collecting a balance raises the down payment but not the
  stored split of the first payment.
- Self-finance requires a guarantor, installment count and interest rate. Shared calculation uses
  principal = price − down payment, flat monthly interest = principal × monthly rate × months,
  plus file charge. EMI is rounded to a whole rupee and the **last EMI absorbs the difference**, so
  the EMIs add up to the total payable. The **first EMI falls one month after the sale date**, the
  rest on the same day of each month, or the last day of a month too short to have it
  (31 Aug → 30 Sep → 31 Oct). This applies to schedules made from 2026-12-27; an existing schedule
  is never recalculated unless its own terms are edited.
- `pendingAmount` is **always 0 for self-finance**: the balance lives on the EMIs, and whether the
  sale is settled is read from `completedAt`. The sale's own payment route refuses self-finance
  whatever an older record holds; money is recorded on the installment account.
- Partial-with-promise tracks `pendingAmount = totalAmount − downPayment`; later payments must
  be positive and no greater than the pending balance. This sale-level promise is distinct from
  `InstallmentPromise`. Company finance tracks company, financed amount, expected date and
  pending/received/overdue/partial status; its default expected date is tomorrow.
- **Two people on one sale** take turns: editing, balance receipts, finance receipts and approval
  lock the sale row (`lockSale`) before reading its figures. An edit locks the EMI account first
  (`lockEmiAccount`), in the same order as an EMI payment, so its "nothing collected yet" check
  holds. An edit sends every figure, so it must name the version it started from
  (`expectedUpdatedAt`); if the sale changed since, it is refused (409) and nothing is overwritten.
  A finance payment already marked received is not replaced by a second receipt (409): set it back
  to pending first.
- Sale dates cannot be future or precede the product's purchase-invoice day.
- **An edit keeps what it does not touch.** Product cannot change; sale type can, on the web too.
  EMI terms/date/price changes rebuild a
  schedule only before installment activity. Any recorded payments, penalty applications,
  rebates or promises block such changes (counts include historical records).
  Ledger, notes, guarantor and penalty-rate edits preserve an unchanged schedule and payments.
  Rebuilding removes old schedule rows/logs; the account's collector is kept. A finance company's receipt
  (status/date/reference) is reset only when the company, the financed amount or the sale type
  changes. A settled sale stays completed unless the edit makes money owed again. Dropping a split
  to one mode removes the stored split.
- With `sales.approval_workflow` on, creators without effective `sales.approve` produce pending
  sales; otherwise creation auto-approves. Product/schedule creation already occurs while pending.
  Approving an already approved sale is idempotent.

## Access, tenancy, and shop scope

- Feature `sales` gates `/api/v1/sales`. Self-finance creation also depends on `installments`;
  approval depends on `sales.approval_workflow`.
- [Effective access](../../packages/shared-types/src/access.ts) = role grants + user grants − user
  denies − disabled-feature permissions − permissions missing prerequisites, iterated to stability.
  Default role labels are not guarantees. Creation needs the matching `sales.create_*`, plus
  customer/product list prerequisites; self-finance creation and editing require `sales.view_real`.
- List/detail/edit/history use `sales.list`, `sales.detail`, `sales.edit`, `sales.view_history`.
  Finance receipt, partial settlement and approval use `sales.record_company_finance_payment`,
  `sales.mark_partial_settled` and `sales.approve`.
- List supports selected-shop or accessible all-shops scope. Creation uses the single
  `shopFilter.shopId`. Shop switching/all-shops require usable
  permissions and tenant-owned active `UserShop` access in
  [shop middleware](../../apps/api/src/middleware/shop-scope.ts).
- **Every by-ID route checks the sale's shop** with `requireInView`
  ([shop-view](../../apps/api/src/middleware/shop-view.ts)): the selected shop, or any accessible
  shop in All Shops, else 404. This covers detail, edit, installments, history, both payment
  routes and approval. An edit from All Shops is saved and audited under the sale's own shop.
  Prisma's [tenant extension](../../apps/api/src/config/database.ts) supplies tenant isolation.
- [Field filtering](../../apps/api/src/middleware/field-access.ts) removes the purchase price, its
  GST (which gives the price away) and profit keys from sales responses without the associated
  section permissions. The profit filter is ignored without `sales.section.profit`, because
  filtering would reveal the cost too. UI section and invoice
  permissions are additional presentation controls, not evidence that every underlying field is
  independently stripped.
- A person limited to assigned accounts ([Installment](installment.md#access-tenancy-and-shop-scope)) gets
  `installmentSchedule: null` in sale responses, and 404 from `/:id/installments`, for accounts not theirs.
- Sanitized-viewer restrictions remove installment access in the shared rulebook. Field collectors
  without sales-view permissions are not classified as sanitized viewers merely for lacking
  `sales.view_real`.

## User workflows

1. Select one shop and an in-stock product; find/create a customer; enter ledger, date and price.
2. Select an authorized sale type, enter its terms, optionally split the initial payment across
   up to three modes, review and submit. Refusals by the sales rules are `SaleError`s: HTTP 400
   (or 404 for a missing record) with a message meant for the user.
3. If approval is enabled, an authorized reviewer opens the pending list and approves.
4. Open sale details for invoice, allowed financial sections and history; record partial-balance
   receipts or company-finance status through their separate actions. An EMI sale offers
   **Open Installment Account** instead.
5. Before editing, distinguish safe metadata changes from EMI term changes. Existing collection
   activity requires correction through installment workflows, not regeneration of the account.

## API contracts and data

Prefix `/api/v1/sales`; JSON uses `sendSuccess`/`sendPaginated`/`sendError`, not bare rows.
Prisma Decimal values may serialize as strings; clients must coerce money deliberately.

| Method and suffix | Actual contract / permission |
|---|---|
| `GET /` | Paginated list; date range, type, customer/product/ledger search, profit thresholds, approval state; `sales.list`. Restricted projection ignores real-only profit filtering. |
| `POST /` | `createSaleSchema`; any create permission at route, exact type permission rechecked by controller; 201. |
| `GET /:id` | Real/restricted detail; `sales.detail`. |
| `PUT /:id` | Full create-shaped payload, not a patch, plus the sale's `updatedAt` as `expectedUpdatedAt`; `sales.edit`, and the new type's create permission when the type changes. 409 if the sale changed since. |
| `GET /finance-companies` | Authenticated lookup; still behind the sales feature gate. |
| `GET /:id/installments` | `sales.detail` and `sales.view_real`. Returns the schedule with its `installments`. |
| `GET /:id/activity` | Modification history; `sales.view_history`. |
| `PUT /:id/finance-payment` | Status plus optional received date/reference; `sales.record_company_finance_payment`. |
| `PUT /:id/record-payment` | Partial-with-promise balance only (400 for self-finance): positive amount, payment mode, optional up-to-three breakdown that adds up/notes; `sales.mark_partial_settled`. |
| `GET /pending-approval/count` | `sales.list`; actual scoped pending count even without approve permission. |
| `POST /:id/approve` | `sales.approve`. Returns the restricted copy without `sales.view_real`. |

[Validation](../../apps/api/src/modules/sales/sales.validation.ts) requires UUID product/customer,
ledger length 1–50, positive price, nonnegative monetary inputs, self-finance count 1–60,
rate 0–100 and penalty/day 0–10,000. Payment modes: cash, credit/debit card, UPI,
bank transfer, cheque. Breakdown length is at most three; its sum is checked by the service, and
modes may repeat (two UPI payments). No sale DELETE/cancel/export endpoint exists in this router despite
catalog permission names.

## Web behavior

Routes are [permission-guarded](../../apps/web/src/App.tsx).
[Hooks](../../apps/web/src/hooks/useSales.ts) use the tenant/shop-aware API client and invalidate
sale queries on writes. List filters live in URL parameters; default dates cover the previous
month's start through today. Active text searching removes date constraints; search is debounced
and sent from two characters. Approval badge/filter/actions and profit filtering are permission-aware.
Creation supports customer/product/guarantor search, financing preview and initial payment splits.
Detail supports permitted invoice/PDF, receivable actions and audit sections.
Register scanning is a prefill aid dependent on OCR, not an alternative sales persistence API.
The sale-detail final-settlement card was removed; surviving settlement API is documented under
[Installment](installment.md). The form makes the same payment checks as the API before sending,
and previews EMIs from the chosen sale date. The edit screen's notice says what an edit of that
sale type changes. Cards worked out from the purchase price need `sales.section.purchase_price`.

## Mobile behavior and differences

NEW Flutter is planned for **all authorized roles**, with staged delivery and eventual authorized
web parity: lookup, creation, permitted editing/approval, invoices and payment-status workflows.
No Flutter implementation is claimed or added. API permissions, tenant selection and shop scope
must remain authoritative on mobile.
Legacy [Expo collections hook](../../apps/mobile/src/hooks/useCollections.ts) can fetch a sale
detail but is not a sales-management app; the API may deny collectors `sales.detail`.
Offline writes, sync/conflict handling, notifications and invoice sharing remain open.

## Dependencies and cross-feature effects

- [Customers](customers.md) supplies customer/guarantor lookup; quick search is tenant-wide.
- [Installment](installment.md) owns EMI payments, promises, penalties and correction history;
  changing sale schedule terms is coordinated with those records.
- Product stock/audit, purchase invoice dates and input GST affect creation and earnings.
- [Customer Searching](customer-searching.md) is a separate register, not another sale table.
- Transfers book the source shop's sale with the shared `nextSaleNumber`.
- Shared [permissions](../../packages/shared-types/src/permissions.ts) and
  [access prerequisites](../../packages/shared-types/src/access.ts) must change together with
  API/UI behavior. Customer detail and purchase history reuse the public projection
  (`toPublicSales`); see [Customers](customers.md#sale-details-inside-customer-responses).

## Code and source references

- API [registration](../../apps/api/src/app.ts),
  [routes](../../apps/api/src/modules/sales/sales.routes.ts),
  [controller](../../apps/api/src/modules/sales/sales.controller.ts),
  [service](../../apps/api/src/modules/sales/sales.service.ts),
  [validation](../../apps/api/src/modules/sales/sales.validation.ts),
  [public projection](../../apps/api/src/modules/sales/sales.public-view.ts).
- Data [schema](../../apps/api/prisma/schema.prisma);
  [EMI/settlement calculator](../../packages/shared-utils/src/emi-calculator.ts).
- Web [hooks](../../apps/web/src/hooks/useSales.ts), list/form/detail/scan links above.
- [Sales API tests](../../apps/api/tests/integration/sales.test.ts),
  [EMI schedule unit tests](../../apps/api/tests/unit/emi-schedule.test.ts),
  [visibility integration tests](../../apps/api/tests/integration/sales-visibility.test.ts),
  [access-rule unit tests](../../apps/api/tests/unit/access-rules.test.ts).

## Verification and acceptance

`npm run test --workspace=apps/api -- tests/integration/sales.test.ts tests/integration/sales-visibility.test.ts tests/unit/emi-schedule.test.ts tests/unit/access-rules.test.ts`
(integration requires the isolated test database). Checked in a browser on 2026-12-27 as the demo
tenant's owner, staff and an accountant without cost access: EMI sale and its account link, split
and partial payments, finance receipt, edits of each type, and a sale of another shop.
Not run: invoice PDF, register scan, approval in the browser.

Acceptance:
- Restricted self-finance list/detail are indistinguishable from cash, including filters/counts;
  NBFC and partial sales remain real. Check customer and nested responses too.
- Cross-tenant IDs fail, inaccessible-shop IDs do not bypass scope, and feature/user denies win.
- Each sale type checks its own permission, not just another granted create permission.
- Failed creation leaves no sale, stock change, copy or schedule; pending approval still has the
  documented inventory effect.
- Metadata edits preserve payments; changed EMI terms with activity fail without mutation.
- Invalid dates, excess partial receipts and stale/missing related records are actionable errors.

## Known gaps and next work

- A balance receipt is added to the down payment and noted in text; it has no payment row of its own.
- Catalog permissions for delete, export and changing the ledger number have no matching route.
- The down payment and financed amount of a company-finance sale are not required to add up to the
  price; the form only shows what remains.
Runtime concurrency, invoices and OCR outcomes were not certified.

## Decisions and review checkpoint

2026-12-27 (options chosen by the RetailERP Master and Sales chats, because the owner asked for the
fixes without questions): the first EMI falls one month after the sale date with month-end days
clamped, and the last EMI absorbs rounding; both for new schedules only. Self-finance must leave
something to finance. Untouched payment figures are not re-validated on an edit, so older sales
stay editable. An EMI sale's pending amount is always 0 (settled by the Master between this chat and
Installment). No schema, permission or stored data was changed; the local development database
had no sales, so no money is known to have been recorded on an EMI sale by mistake.

Review checkpoint: **2026-11-10**, source-reviewed; API is authoritative.
Current self-finance-only sanitization and permission-based access are recorded above rather than
the broader historical description. Flutter is approved direction, not implementation.
See [ADR-0001 amendments](../adr/0001-per-emi-overdue-installment-model.md) for EMI policy.
The coordinator owns `docs/features/checkpoints.json`; this task does not edit its inventory/hashes.
