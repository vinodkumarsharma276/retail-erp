# Distributors

## Purpose and scope

**Distributors** (`/distributors`, Inventory navigation) maintains tenant supplier identity,
contact/tax/bank details, supplied categories, stock/invoices and money paid/owed. It also
imports creditors, consolidates duplicates and performs explicit destructive account clearing.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented, with shop-scope differences | CRUD, duplicate checking/import, merge, delete impact, payments and clearing in [routes](../../apps/api/src/modules/distributors/distributors.routes.ts); HTTP integration tests in [distributors.test.ts](../../apps/api/tests/integration/distributors.test.ts). |
| Web | Implemented | List/form/detail/import, multi-select merge/delete/clear and multi-tender payment dialogs. |
| Flutter | Planned, not implemented | Approved new target for every authorized tenant role, eventual full web parity; existing Expo remains legacy. |

Reviewed **2026-11-10**, re-checked and changed 2026-11-15. API routes are covered by
integration tests (see Verification); the web dialogs were type-checked, not run in a browser.
Future clients must use the shared API as source of truth rather than implement separate
supplier accounting.

## Business rules and invariants

- Suppliers are tenant-wide, not owned by one shop. Categories are a set through
  `DistributorCategory`; purchases maintain links as stock is acquired.
- **PAN follows the GSTIN (since 2026-11-15):** characters 3–12 of a valid GSTIN are the
  holder's PAN, so a blank PAN is filled from the GSTIN on API create/edit, by the creditor
  import parser and by purchase import (new suppliers and "fill in missing details"). A PAN
  someone entered is never replaced. On create/edit the derived PAN is applied after the
  duplicate checks, so another state's GSTIN with the same PAN (a branch) is not refused.
  The web form shows the PAN it will use as the PAN box's placeholder rather than typing it in.
- Totals count purchased product rows. Paid total is invoice amounts paid plus unused
  advances; pending is non-settled invoice net minus paid minus unused advances. Pending
  can be **negative**, representing money waiting for future bills.
- Supplier payment accepts 1–10 tenders, preserving each mode/reference and allocating
  oldest invoices first (same-date bills in the order entered) across the payment. Amounts
  are counted in paise, so parts that add up to a bill leave it `paid`. Each tender's mode
  must be one of `cash`, `credit_card`, `debit_card`, `upi`, `bank_transfer`, `cheque`
  (400 otherwise). The legacy single `{ amount, paymentMode }` payload is one tender.
- **Header shop decides which bills are paid (since 2026-11-15):** with one shop selected,
  only that shop's open bills are paid and any excess becomes that shop's SupplierAdvance
  (with no open bills there, the whole payment is an advance). In All Shops, bills in every
  shop are paid oldest first and excess is returned unallocated, not recorded; with no open
  bills anywhere the request is refused (400). Bank settlement already passes its row's shop.
- Advances later pay bills for the **same supplier and shop**, oldest advance then oldest
  bill, creating traceable PurchasePayment rows. History identifies advance rows and
  payments originating from advances to distinguish movement from fresh money.
- Plain delete refuses suppliers with bills, stock or advances. Bank-statement rows linked
  to a deleted supplier stay, with no supplier (`onDelete: SetNull`). Explicit cascade
  removes their invoices, eligible stock (including stock carrying the supplier's name
  outside its bills) and audit trails only after the shared purchase deletion guard;
  sold/transferred/non-stock/paid inventory is not made erasable.
- Merge moves purchases, products, advances, bank-statement supplier links and
  deduplicated categories to a retained supplier, then deletes sources, in one transaction.
  Open advances on the retained supplier are then used on that shop's unpaid bills (as a new
  bill would). It does not merge contact profiles or recalculate invoice values.
- **Clear payments is not payment reversal:** it deletes payments/advances, sets every
  affected bill to `amountPaid=0, paymentStatus='settled'`, and records an audit log.
  Both paid and owed become zero within the covered shops; original invoices remain.
  Several suppliers are cleared in **one transaction**: a failure clears none of them.
  Because settled bills have `amountPaid=0`, the shared purchase deletion guard no longer
  blocks them on payments: after clearing, those bills (and an explicit supplier cascade)
  can be deleted if their stock is still unsold.

## Access, tenancy, and shop scope

- Menu/page: `nav.distributors` / `distributors.list`; module feature `distributors`.
- Detail/create/edit/delete/merge use `distributors.detail`, `.create`, `.edit`, `.delete`,
  `.merge`. Duplicate checks and creditor import require create.
- Supplier-wide payments use **`purchases.record_payment`**, not a distributor payment key.
  Clearing requires `distributors.clear_payments`, owner-only in default grants, but still
  permission-based; its prerequisite is distributor detail.
- API field stripping: bank details require `distributors.view_bank_details`; GST/PAN
  require `distributors.view_gst`; credit limit requires `distributors.view_credit_limit`.
- Identity, list/detail totals, products, history, merge/delete and import have no shopScope
  middleware and are tenant-wide. Prisma supplies tenant filtering.
- Payment runs shopScope: a single header shop limits the bills paid and holds any excess;
  All Shops (`shops.view_all`) pays across the user's tenant. Clearing separately resolves
  **all active UserShop memberships** irrespective of header selection, so its coverage may
  be narrower than the tenant-wide displayed totals; the preview's `notCovered` reports what
  stays in the tenant's other shops (names and per-shop paid/pending).
- Effective permission prerequisites/plan features, rather than role labels, apply.
- `purchases.create`, `purchases.create_unbilled` and `purchases.edit` require
  `distributors.list` ([access rulebook](../../packages/shared-types/src/access.ts)); removing
  supplier list access silently removes purchase entry/editing too.

Default role templates ([permissions.ts](../../packages/shared-types/src/permissions.ts)), which
tenants can change in [Settings](settings.md):

| Role | Distributor access |
|---|---|
| Owner | Everything, including `distributors.clear_payments`. |
| Admin | Everything except clearing payments. |
| Accountant | List, detail, create, edit, delete, merge; bank/GST/credit-limit fields; `purchases.record_payment`. No clearing. |
| Others (sanitized), Employee | None. |

Tenant `vn` also removed clearing from its accountants and its custom **Collector** role has no
distributor access ([roles and tenant accounts](authentication-and-access.md#roles-and-tenant-accounts)),
so only owners can clear payments there.

## User workflows

1. Search/sort suppliers, inspect pending/paid/stock totals and open the relevant record.
2. Add/edit a supplier using the shared form and resolve duplicate field/name warnings.
3. Import a Tally Sundry Creditors workbook: browser checks required columns, server previews
   create/fill/unchanged actions, then commit after duplicate review.
4. Open detail tabs **Products, Payments, Invoices, Missing details**. Start a supplier-preset
   purchase after selecting a single shop.
5. Pay the supplier in one or several tender parts; review allocated invoices and any
   recorded advance/unallocated excess. With one shop selected, the dialog shows and pays
   only that shop's open bills. Use payment history, not just the total.
6. For duplicates, choose a retained record and merge. For deletion, preview affected
   counts and explicitly choose whether eligible purchases/stock may go too.
7. Clear accounts only after the separate preview and destructive confirmation; this
   intentionally removes payment history and extinguishes pending balances in the user's
   shops. The preview lists balances that stay in shops the user does not belong to.

## API contracts and data

Prefix `/api/v1/distributors`; standard success/error envelopes; list/products paginated.

| Method/path | Contract |
|---|---|
| `GET /` | page/pageSize/search, sortBy/sortDir; text columns and computed pending/paid/unit totals are sortable. |
| `POST /`, `GET /:id`, `PUT /:id` | Create/detail/update supplier and category links. |
| `GET /:id/products` | Products with purchase/shop context, optional invoice-date filters. |
| `GET /:id/payments` | Flattened invoice payments and advances, newest payment date first. |
| `POST /:id/payments` | Tenders (mode from the fixed list) or legacy amount/mode; date, references/notes; header-shop FIFO allocation summary `{ totalDistributed, invoicesPaidFull, invoicesPaidPartial, advanceAmount, remainingAmount }`. |
| `POST /check-duplicates` | Up to 5,000 candidates with identity fields, optional excludeId; reports clashes/similar names. |
| `POST /import/preview`, `POST /import` | Up to 5,000 mapped creditor rows, 10 MB body. |
| `POST /deletion-impact` | `{ ids }`, up to 1,000; affected business counts. |
| `POST /delete` | `{ ids, cascade? }`, up to 1,000; safe refusal unless cascade explicitly requested. |
| `POST /merge` | `{ sourceIds, targetId }`, up to 50 sources; target cannot be a source (409). |
| `POST /clear-payments/preview`, `POST /clear-payments` | `{ ids }`, up to 1,000; member-shop impact plus `notCovered: { paid, pending, shops[] }`; clear is one transaction. |

Manual validation requires company/contact/phone/address/city/state/six-character pincode;
tax/bank fields are optional length-bounded values, not blanket proof of valid GSTIN/IFSC.
Two different duplicate rules apply:

- `POST /` and `PUT /:id` refuse (409) an **exact, unnormalized** match on GSTIN, PAN or bank
  account number. They do not check phone, and a differently cased/spaced GSTIN passes.
- `check-duplicates` and creditor import use the shared
  [duplicate rules](../../packages/shared-utils/src/distributor-duplicates.ts): normalized
  GSTIN, PAN and **phone** are hard clashes (bank account is not checked); similar names are
  advisory. Rows in one batch are also compared with earlier rows of the same batch.

Creditor import matches GST then normalized name, fills blanks without replacing maintained
values and creates imported suppliers with review metadata. Closing Cr/Dr/net figures are
stored as source metadata, **not opening payables or purchases**. Hard identity clashes
block commit (409); similar-name detection is advisory, optionally AI-assisted when configured.
Commit writes the planned supplier changes transactionally.

Models: `Distributor`, `DistributorCategory`, `Product`, `Purchase`, `PurchasePayment`,
`SupplierAdvance`, `AuditLog`, `UserShop`; money is Decimal/string at the boundary.

## Web behavior

- Nested routes: `/distributors/new`, `/distributors/import`, `/distributors/:id`,
  `/distributors/:id/edit`, independently permission guarded.
- List supports stable selection across pages, fetching matching IDs for broader selection,
  totals sorting and bulk merge/delete/clear. Impact previews make destructive choices explicit.
- Detail shows contact/tax/bank/category information and completeness guidance for imported
  suppliers. Invoice queries use `allShops=true`; see the purchase API's legacy admin-only
  interpretation, which can differ from this page's tenant-wide headline totals. The
  **Make Payment** amount and dialog use only the header shop's open bills (all shops in
  All Shops mode), matching the API.
- The multi-tender dialog reports results rather than pretending excess always paid a bill.
  All Shops disables new purchase entry but not supplier identity maintenance.
- The clear dialog states that clearing covers the shops the user belongs to and lists any
  `notCovered` shop balances that will remain.

## Mobile behavior and differences

Planned Flutter parity includes supplier search/detail, authorized contact maintenance,
invoice/payment history, multi-tender payment/advances, duplicate/import review and guarded
merge/delete/clear. Staging and file import UX remain open. Flutter/offline writes,
notifications and background sync are not implemented; legacy Expo is not parity evidence.

## Dependencies and cross-feature effects

- [Purchases](purchases.md) defines invoice creation, deletion guards and settled semantics;
  [products](products.md) links suppliers to physical stock. Since 2026-11-15 a purchase
  import can link a sheet supplier to an existing record (look-alikes by PAN, phone or name),
  create one deliberately, and — only for fields the person ticks — overwrite GSTIN, PAN,
  phone, address, city, state or PIN with the sheet's value; blanks are still filled only
  with "fill in missing supplier details".
- [Transfers](transfers.md) may create a supplier representing a source shop.
- Bank statement settlement shares supplier payments/advances and their undo helper; clearing
  must not be interpreted as restoring bank transactions or issuing a refund. Bank payments
  pass their row's shop explicitly, so the header-shop change does not alter them. Merge now
  carries bank rows' supplier links to the retained supplier (provenance kept).
- Merge can make originally separate invoice identities coincide; coordinate any future
  supplier/invoice uniqueness rule with imports and retained historical records.

## Code and source references

- API [routes](../../apps/api/src/modules/distributors/distributors.routes.ts),
  [controller](../../apps/api/src/modules/distributors/distributors.controller.ts),
  [service](../../apps/api/src/modules/distributors/distributors.service.ts),
  [validation](../../apps/api/src/modules/distributors/distributors.validation.ts),
  [import](../../apps/api/src/modules/distributors/distributors.import.ts),
  [AI name adjudicator](../../apps/api/src/modules/distributors/name-adjudicator.ts),
  [advances/undo](../../apps/api/src/modules/distributors/supplier-advances.ts).
- Web [pages/dialogs](../../apps/web/src/pages/distributors),
  [hook](../../apps/web/src/hooks/useDistributors.ts),
  [creditor reader](../../apps/web/src/lib/creditor-import.ts),
  [completeness](../../apps/web/src/lib/distributor-completeness.ts), shared
  [form](../../apps/web/src/components/DistributorForm.tsx),
  [add](../../apps/web/src/components/AddDistributorDialog.tsx),
  [merge](../../apps/web/src/components/MergeDistributorsDialog.tsx) and
  [delete](../../apps/web/src/components/DeleteDistributorsDialog.tsx) dialogs,
  [routes](../../apps/web/src/App.tsx), clear dialog in [pages](../../apps/web/src/pages/distributors/ClearPaymentsDialog.tsx).
- Tests: [distributors.test.ts](../../apps/api/tests/integration/distributors.test.ts) (HTTP),
  [bank-supplier-payment.test.ts](../../apps/api/tests/integration/bank-supplier-payment.test.ts).
- Shared [creditor sheet parser](../../packages/shared-utils/src/creditor-sheet.ts),
  [duplicate rules](../../packages/shared-utils/src/distributor-duplicates.ts),
  [types](../../packages/shared-types/src/distributor.types.ts).
- Other modules that match or pay suppliers: OCR
  [distributor match](../../apps/api/src/modules/ocr/utils/distributor-match.ts), bank
  [supplier payment card](../../apps/web/src/pages/bank/components/SupplierPaymentCard.tsx).
- Scripts: [import-creditors.ts](../../apps/api/prisma/seed/import-creditors.ts),
  [distributors.seed.ts](../../apps/api/prisma/seed/distributors.seed.ts),
  [link-transfer-distributors.ts](../../apps/api/prisma/seed/link-transfer-distributors.ts).
- [Schema](../../apps/api/prisma/schema.prisma),
  [field access](../../apps/api/src/middleware/field-access.ts),
  [permissions](../../packages/shared-types/src/permissions.ts),
  [access rulebook](../../packages/shared-types/src/access.ts), [context](../CONTEXT.md).

## Verification and acceptance

2026-11-15, all run against the separate test database:

- [distributors.test.ts](../../apps/api/tests/integration/distributors.test.ts) — 17 HTTP
  tests through the real app (synthetic tenants): P1–P7 split payments, paisa rounding,
  same-date order, All Shops excess/refusal, header-shop advance and legacy payload, payment
  mode/permission refusals, totals and cross-page sorting; X1–X5 clearing permission/coverage
  /`notCovered`, all-or-nothing batch clearing, plain and cascade delete guards, merge
  (bills, stock, advances, categories, bank links, advance use); I1–I5 CRUD/409 clashes,
  field stripping, tenant isolation and feature switch, duplicate check, creditor import;
  I6 PAN from GSTIN (API create/edit, branch GSTIN allowed, typed PAN kept, purchase import
  new supplier and blank-fill).
  Before the 2026-11-15 changes, exactly the 8 tests for approved changes failed; all 18 pass.
- [bank-supplier-payment.test.ts](../../apps/api/tests/integration/bank-supplier-payment.test.ts)
  (service level: advances, merge carrying an advance, clearing C1–C3) — 15/15 pass.
- Full API suite `npm test`: 30 files, 403 tests pass. `npx turbo typecheck`: 5/5.
- Not run: the web payment/clear dialogs in a browser; Flutter (no implementation).

Remaining acceptance: browser check of the header-shop payment dialog and the clear dialog's
"not cleared" list; supplier products tab date filters; payment history ordering.

## Known gaps and next work

- Displayed tenant totals and membership-scoped clearing can still disagree for users who
  are not members of every shop; the preview now says what stays, but nothing clears it.
- Detail computes the payable subset from a bounded purchase query (requested pageSize
  1,000), with role-specific allShops behavior; do not equate it with server aggregate totals.
- Create/update duplicate checks are exact and unnormalized (no phone; case/spacing passes),
  unlike the normalized `check-duplicates`/import rule. Transfer-created suppliers take the
  shop's PAN, which shops always have.
- Plain delete silently unlinks bank-statement rows from the deleted supplier.
- Clearing makes settled bills deletable by the purchase deletion guard (owned by
  [purchases](purchases.md)).
- No Flutter implementation exists.

## Decisions and review checkpoint

2026-11-15 (owner request): a supplier's blank PAN is always filled from its GSTIN. The
purchase import change is two lines in `purchases.import.ts` (purchases chat's module) —
flagged there for review; its own tests still pass.

2026-11-15 (owner): all 98 local `vn` suppliers, their 10 linked bank rows and the one advance
were deleted on request (data operation, no code change).

2026-11-15 (distributors chat, approved by the owner): supplier payment with one header shop
pays only that shop's bills (All Shops unchanged); split payments are counted in paise;
same-date bills paid in entry order; tender payment modes validated (400); multi-supplier
clearing is one transaction; the clear preview reports `notCovered` balances; merge moves
bank-row links and uses moved advances on open bills. Covered by `distributors.test.ts`.

2026-11-15 (distributors chat): source re-review found drift — existing service-level tests in
the bank test file, the two duplicate rules, merge unlinking bank rows, clearing making bills
deletable, and a multi-tender rounding defect.

2026-11-15: re-reviewed for a dedicated distributors chat. No distributor module code changed
since 2026-11-10; added role/prerequisite access, supplier code outside the module and test
coverage. Purchase-import supplier linking (2026-11-15) is owned by [purchases](purchases.md).

2026-11-10: distinguish supplier identity, cross-shop bill allocation, shop-held advances and
membership-scoped clearing. Flutter is the approved eventual authorized-web-parity client;
shared API remains authoritative. No checkpoint inventory/hashes were modified.
