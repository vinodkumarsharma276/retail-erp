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

Reviewed **2026-11-10**, re-checked and changed 2026-11-15 and 2026-12-27. API routes are covered
by integration tests; the payment, clear, delete and edit screens were run in a browser on
2026-12-27 (see Verification).
Future clients must use the shared API as source of truth rather than implement separate
supplier accounting.

## Business rules and invariants

- **Suppliers belong to a shop (since 2026-11-15, owner decision).** Each shop is its own GST
  entity with its own books, so `Distributor.shopId` names the owning shop and a supplier two
  shops buy from is **two records**, one per shop. Lists, detail, duplicate checks, purchase
  entry/import, OCR matching and bank-row supplier matching only see the shop's own suppliers;
  All Shops lists every reachable shop's suppliers with a Shop column. Adding (form or creditor
  import) needs one shop chosen (400 in All Shops). Merge only joins suppliers of one shop.
  Migration `20261115150000_distributors_per_shop` gave existing suppliers a shop: used by one
  shop → that shop; used by several → the busiest keeps the record and every other shop gets a
  copy with its bills, advances, bank rows and categories (stock follows its bill); unused →
  the creator's primary shop. Categories are a set through `DistributorCategory`; purchases
  maintain links as stock is acquired.
- **PAN follows the GSTIN (since 2026-11-15):** characters 3–12 of a valid GSTIN are the
  holder's PAN, so a blank PAN is filled from the GSTIN on API create/edit, by the creditor
  import parser and by purchase import ("fill in missing details"). A PAN
  someone entered is never replaced.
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
  shop are paid oldest first and the excess (or, with no open bills, the whole payment) becomes
  an advance in the **supplier's own shop** (since 2026-12-27; before, it was reported but not
  recorded). Bank settlement already passes its row's shop.
- **Waiting for a busy supplier (since 2026-12-27):** a request waits at most 4 seconds for the
  supplier's lock, then answers 409 "Someone else is changing this supplier's account right now.
  Nothing was saved — please try again in a few seconds." Before, it hung until the other work
  finished and then failed with a database message: Prisma's own 5 s limit cannot stop a waiting
  query. `lockSuppliers` sets the limit; `supplierTransaction` gives such transactions 15 s and
  turns a timed-out one into the same message. Use both for new code.
- **One change to a supplier's account at a time (since 2026-12-27).** Every path that changes a
  bill's paid amount or an advance takes the supplier's lock with `lockSuppliers`
  ([supplier-advances.ts](../../apps/api/src/modules/distributors/supplier-advances.ts)) and only
  then reads the figures: supplier payment, payment on one invoice, bank settlement and its undo,
  using an advance on a new or edited bill, merge, clear, and deleting a bill or a supplier with
  its history. Two payments at the same moment therefore both count, a payment never takes a bill
  beyond what it owes, and the excess follows the advance rules above. **New code that writes
  `amountPaid`, `paymentStatus`, `PurchasePayment` or `SupplierAdvance` must do the same**: lock
  first, read after, on the transaction client. The lock is the supplier's row (tenant-filtered
  raw SQL, several suppliers in id order in one statement); it is `FOR NO KEY UPDATE`, because a
  bill being entered already holds a key share on that row and `FOR UPDATE` would deadlock two
  of them. Merge and supplier delete use `FOR UPDATE`.
- Advances later pay bills for the **same supplier and shop**, oldest advance then oldest
  bill, creating traceable PurchasePayment rows. History identifies advance rows and
  payments originating from advances to distinguish movement from fresh money.
- Plain delete refuses suppliers with bills, stock or advances. The delete dialog says first how
  many bank entries name the supplier. Bank-statement rows linked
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
- Every distributor route runs shopScope. Routes naming suppliers (`/:id…`, delete, impact,
  merge, clearing) pass `requireDistributorsInView`
  ([distributor-scope.ts](../../apps/api/src/modules/distributors/distributor-scope.ts)): a
  supplier outside the header shop (or outside the user's shops in All Shops) is 404. Prisma
  supplies tenant filtering. Duplicate rules (GSTIN/PAN/bank account on create/edit, the
  normalized `check-duplicates` and the creditor import) compare within the owning shop.
- **A save never writes a field the person may not see (since 2026-12-27).** `PUT /:id` drops
  GSTIN/PAN, bank details or credit limit from the body for users without the matching view
  permission (`hiddenFieldsFor` in [field access](../../apps/api/src/middleware/field-access.ts)):
  their form can only hold a blank or 0 for it. The edit form does not offer those fields, and the
  detail page and Missing details leave them out instead of showing them as missing.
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
4. Open detail tabs **Products Purchased, All Invoices, Pending Invoices, Payment History,
   Missing details**. All Invoices lists every bill from the supplier (newest first, 20 a
   page, linked to the purchase, with shop, date, units, total/paid/pending, status and an
   "Unbilled" mark); Pending Invoices shows only `pending`/`partial` bills, filtered by the
   server. Start a supplier-preset purchase after selecting a single shop.
5. Pay the supplier in one or several tender parts; review allocated invoices and any
   recorded advance. With one shop selected, the dialog shows and pays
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
| `POST /`, `GET /:id`, `PUT /:id` | Create/detail/update supplier and category links. Detail adds `openBills: { count, due }`: what a payment made now would find owed (header shop's bills, or every shop's). |
| `GET /:id/products` | Products with purchase/shop context, optional invoice-date filters. |
| `GET /:id/payments` | Flattened invoice payments and advances, newest payment date first. |
| `POST /:id/payments` | Tenders (mode from the fixed list) or legacy amount/mode; date, references/notes; header-shop FIFO allocation summary `{ totalDistributed, invoicesPaidFull, invoicesPaidPartial, advanceAmount, remainingAmount }`. |
| `POST /check-duplicates` | Up to 5,000 candidates with identity fields (incl. bank account), optional excludeId; reports clashes/similar names. Needs one shop, except a single supplier being edited, which is checked in its own shop. |
| `POST /import/preview`, `POST /import` | Up to 5,000 mapped creditor rows, 10 MB body. |
| `POST /deletion-impact` | `{ ids }`, up to 1,000; per supplier `purchases`, `products`, `bankRows`. |
| `POST /delete` | `{ ids, cascade? }`, up to 1,000; safe refusal unless cascade explicitly requested. |
| `POST /merge` | `{ sourceIds, targetId }`, up to 50 sources; target cannot be a source (409). |
| `POST /clear-payments/preview`, `POST /clear-payments` | `{ ids }`, up to 1,000; member-shop impact plus `notCovered: { paid, pending, shops[] }`; clear is one transaction. |

Manual validation requires company/contact/address/city/state/six-character pincode.
**Phone is optional (since 2026-11-15)** on API create/edit and in the shared web form (also
used by the purchase screens' "add supplier" dialog): blank is stored as `''`, a number given
must be 10–15 characters (the form also checks a 10-digit mobile). A supplier without a phone
is flagged by the existing completeness rules — phone is an *important* missing detail, so the
list shows the red mark and the Missing details tab counts it until a phone is added.
Tax/bank fields are optional length-bounded values, not blanket proof of valid GSTIN/IFSC.
**One duplicate rule everywhere (since 2026-12-27):** create, edit, `check-duplicates` and the
creditor import all use [findDuplicateDistributors](../../packages/shared-utils/src/distributor-duplicates.ts),
within the owning shop:

- GSTIN, PAN, phone and bank account are hard clashes (409 on save), compared without case,
  spaces or punctuation; the phone by its last ten digits. A record with only a GSTIN counts as
  having the PAN inside it. Similar names are advisory. Rows in one batch are also compared with
  earlier rows of the same batch.
- **One business registered in two states is not a clash:** the same PAN inside two different
  valid GSTINs may share phone and bank account too (`separateRegistrations`). If either record
  has no GSTIN, the shared PAN is a clash. The creditor import does not match such a row to the
  other branch by name.
- **An edit is only refused for a clash it creates.** What the supplier already shares with
  another record, or a name it already had, does not stop an unrelated change.
- GSTIN, PAN and IFSC are stored in capitals.
- **A similar name never outweighs two different registrations (2026-12-06).** Two suppliers
  whose PANs are both known and differ are different legal businesses, so they are not called
  similar however alike the names (`provablyDifferentBusinesses`, PAN taken from the PAN field
  or from inside a valid GSTIN). "BRS ELECTRONICS" (PAN AATFB1523C) was being shown as "Similar
  to BHARDWAJ ELECTRONICS" (PAN CPHPB2768G) — another new supplier on the same sheet — on a
  name score of 0.65, all from the shared word "Electronics". The same rule gates the purchase
  import's look-alikes and keeps such pairs away from the name adjudicator (not sent, not paid
  for). A similar name still warns when either side has no registration, and one business
  registered in two states (same PAN, two GSTINs) is unaffected. Tests: unit
  `distributor-duplicates.test.ts`. *Not covered:* a mistyped GSTIN that is still well-formed
  reads as a different business, so the name no longer flags it.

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
  interpretation, which can differ from this page's tenant-wide headline totals. Both invoice
  tabs share one table; the pending tab asks the purchases list for
  `paymentStatus=pending,partial`. The **Make Payment** amount and dialog use the detail's
  `openBills`, added up by the server (since 2026-12-27; before, only the first 100 bills were
  counted). It is offered as **Pay in advance** when nothing is owed, in All Shops too.
- The edit form sends **only what was changed**; an emptied optional field is sent as null and
  removed. Category boxes show top-level categories, but the exact types linked to the supplier
  are kept while their box stays ticked (before 2026-12-27 any save replaced them with the
  top-level ones). "Save anyway" on a similar name saves.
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
  import can link a sheet supplier to an existing record (look-alikes by PAN, phone or name)
  and — only for fields the person ticks — overwrite GSTIN, PAN,
  phone, address, city, state or PIN with the sheet's value; blanks are still filled only
  with "fill in missing supplier details". The import **never creates a supplier**: one not
  on file is added from the review through this feature's form (`AddDistributorDialog` with a
  `prefill` from the sheet), so the usual create permission and duplicate checks apply.
- [Transfers](transfers.md) create (or reuse) a supplier representing the source shop **in the
  destination shop**, matched there by GSTIN.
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

- [distributors.test.ts](../../apps/api/tests/integration/distributors.test.ts) — 18 HTTP
  tests through the real app (synthetic tenants): P1–P7 split payments, paisa rounding,
  same-date order, All Shops excess, header-shop advance and legacy payload, payment
  mode/permission refusals, totals and cross-page sorting; P8 the supplier's invoices, all or
  only `pending,partial`; X1–X5 clearing permission/coverage
  /`notCovered`, all-or-nothing batch clearing, plain and cascade delete guards, merge
  (bills, stock, advances, categories, bank links, advance use); I1–I5 CRUD/409 clashes
  (I1b: add/edit without a phone, short phone refused),
  field stripping, tenant isolation and feature switch, duplicate check, creditor import;
  I6 PAN from GSTIN (API create/edit, branch GSTIN allowed, typed PAN kept, purchase import
  blank-fill; since the no-auto-create change it also asserts the import refuses a supplier
  not on file instead of creating it).
  Before the 2026-11-15 changes, exactly the 8 tests for approved changes failed; all 18 pass.
- [bank-supplier-payment.test.ts](../../apps/api/tests/integration/bank-supplier-payment.test.ts)
  (service level: advances, merge carrying an advance, clearing C1–C3) — 15/15 pass.
- Full API suite `npm test`: 30 files pass (2026-11-15, after suppliers became per shop).
  `npx turbo typecheck`: 5/5. New **I7** covers per-shop add/list/open/duplicate check/purchase,
  X5 a refused cross-shop merge; unknown ids now get 404 from the in-view guard.
- Browser (Star tenant): All Shops list shows the Shop column and hides Add/Import; a test
  supplier was added and removed. 2026-11-15: All Invoices showed 3 test bills (paid, partial,
  pending), Pending Invoices the 2 owed, Make Payment ₹25,000; test data removed.

2026-12-27, payments at the same moment, against a separate local test database:

- [distributors.test.ts](../../apps/api/tests/integration/distributors.test.ts) S1–S12 (13 tests;
  the file had 34 then) overlap two requests on separate connections: a third connection holds a
  row until both are waiting, so the overlap does not depend on timing. All 13 failed on the old
  code (S1: payments of ₹400 and ₹300 left ₹300 on the bill) and pass now, five runs in a row.
- A one-off mixed load (12 rounds, 120 overlapping requests: payments, bills, edits, clearing in
  opposite orders, merge, delete) had no deadlock or server error, and every bill and advance
  matched its payment rows. Not kept as a test.
- Full API suite: 39 files, 512 tests pass. `npx turbo typecheck`: 5/5. No browser run.

2026-12-27, the reported gaps, same way (15 of the new or changed tests failed on the old code):

- [distributors.test.ts](../../apps/api/tests/integration/distributors.test.ts), now 42 tests: P4
  All Shops excess kept, P9 130 open bills counted, W1 a busy supplier (supplier payment, invoice
  payment, bank entry), I8 one duplicate rule on save, I9 one business in two states edited and
  imported, I10 emptied and unseen details, I11 bank entries counted before a delete.
  [distributor-duplicates.test.ts](../../apps/api/tests/unit/distributor-duplicates.test.ts):
  branches, bank account, edits.
- Full API suite: 42 files, 552 tests pass. `npx turbo typecheck`: 5/5.
- Browser (Edge, Star demo data in a throwaway database, 28 scripted checks): Make Payment with
  130 bills, two parts and an advance; All Shops payment; clear dialog with its "Not cleared"
  list; delete dialog's bank warning; editing a branch, emptying details, exact categories kept,
  "save anyway"; clash message; an accountant without tax/bank/credit view; the "try again"
  message and a successful second try.

Remaining acceptance: the creditor import *screen* with branch rows (tested through the API
only); supplier products tab date filters; payment history ordering.

## Known gaps and next work

- Totals and clearing can only disagree for old data: a user sees suppliers of shops they belong
  to, and a supplier's bills are in its own shop. Bills of such a supplier left in another shop
  (see below) stay after clearing; the preview lists them.
- Two people adding the same new supplier at the same moment can still both succeed: the
  duplicate check is not a database constraint.
- A mobile shared by two different businesses blocks the second one (the import and the form
  always did; since 2026-12-27 the API does too).
- Transfer-created suppliers take the shop's PAN, which shops always have.
- Bills hit by the old same-moment bug keep a paid amount lower than their payment rows. A new
  payment on that invoice corrects it; a supplier-wide payment does not, and nothing repairs
  them in bulk.
- Behind a very large clearing, other changes to those suppliers are answered "try again" until
  it finishes; nothing retries by itself.
- A bank row deleted at the very moment it is being recorded as a payment can leave the payment
  on the books without its bank link.
- Clearing makes settled bills deletable by the purchase deletion guard (owned by
  [purchases](purchases.md)).
- Older data may hold a supplier's bills in a shop other than its own only if written outside
  the services (the migration split every such case). Payment/clearing code still copes with
  bills in several shops, but the services no longer create them.
- No Flutter implementation exists.

## Decisions and review checkpoint

2026-12-27 (owner: "fix everything", choices left to the chat): one business in two states may
share PAN, phone and bank account when both records have a GSTIN; the API refuses a shared phone
like the form and the import do; All Shops excess goes to the supplier's own shop; a save ignores
fields the person cannot see instead of refusing it, so an older open tab does no harm; a delete
warns about bank entries but does not block; a busy supplier is answered after 4 seconds.

2026-12-27 (owner asked for the fix and left the choices to the chat): same-moment payments take
turns per supplier, by a row lock rather than by retrying. An invoice payment that no longer fits
its bill is accepted, not refused: the bill takes what it owes and the rest becomes the shop's
advance, used at once on its other open bills. A bank withdrawal that no longer fits still asks
first (422 `advance_needed`), and the same bank row sent twice is recorded once. The checkpoint
was not advanced with this change; the coordinator does that.

2026-11-15 (owner): **suppliers belong to one shop** ("fully separate per shop: the same
supplier is a separate record in each shop it supplies"). Prompted by suppliers added while
importing into Vinod Electronics appearing in every shop. Local `vn` after migration: both
suppliers (NAVEEN ELECTRONICS, SATYAM SALES PVT LTD) are VE's.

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
