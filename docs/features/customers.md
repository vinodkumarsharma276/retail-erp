# Customers

## Purpose and scope

Maintain tenant customer identities, contact/address/business fields and guarantor relationships,
and find repeat customers across shops. Web left rail **Customers** opens `/customers`;
related routes are `/customers/new`, `/customers/:id` and `/customers/:id/edit`.
[Customer Searching](customer-searching.md) is a separate account-register feature filed under
these identities; [Sales](sales.md) and [Installment](installment.md) consume them.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented | [Routes](../../apps/api/src/modules/customers/customers.routes.ts), [service](../../apps/api/src/modules/customers/customers.service.ts); CRUD without delete, search, sales history and two different reliability endpoints. |
| Web | Implemented | [List](../../apps/web/src/pages/customers/CustomerListPage.tsx), [form](../../apps/web/src/pages/customers/CustomerFormPage.tsx), [detail](../../apps/web/src/pages/customers/CustomerDetailPage.tsx). |
| Flutter | Planned | New app for all authorized roles, staged toward authorized web parity; legacy Expo collections only display customer context. |

Reviewed against source and tested through the HTTP routes and the web screens on **2026-12-27**
(see Verification). Flutter is not started. No Flutter implementation is part of this work.

## Business rules and invariants

- Customer code is tenant-sequenced `CUST-<n>`, at least four digits, growing beyond 9999.
  Creation uses numeric [lastCustomerCode](../../apps/api/src/utils/id-generator.ts), not
  lexicographic descending code order. This is not a claim that concurrent creates are retry-safe.
- Create requires name and phone; the general customer API does not enforce phone uniqueness or
  automatically merge records. Never identify relatives as one customer just because they share
  a phone. Name-plus-mobile matching is specifically the Customer Searching import/create policy.
- A customer belongs to a shop and records its creator. General update does not expose a shop
  move. Cross-shop sale lookup deliberately finds existing identities without duplicating them.
- `isGuarantor`, nullable `guarantorId` and reverse guaranteed-customer relationships use Customer
  records, not an independent guarantor table. Services check referenced guarantor existence
  within the tenant and refuse a customer as their own guarantor, directly or round a loop. A loop
  already in the data is left alone and does not block other edits. Guarantor changes run one at a time per tenant.
- Individual/business type, business name, GSTIN, zone, address, alternate contact and
  `dynamicAttributes` are supported. General API validation does not require business name/GSTIN
  for business type. Optional blank GSTIN becomes null.
- **Editing checks only what changes.** Old customers hold values today's rules refuse (no phone, a
  short Aadhaar); they stay editable, and a new value for those fields must be valid.
- Two different measures, named apart so they are not mistaken for each other:
  **Installment risk** (`/reliability`, `riskBand` low/medium/high) covers promises and payments of the
  last `windowDays` days plus what is overdue and owed now, and is the only one shown on screens;
  the **lifetime payment score** (`/installment-history`, `lifetimePaymentScore` 0-100 and
  `lifetimePaymentRating`) covers every schedule ever, including absorbed/rescheduled rows, and has no
  screen yet. They can disagree.
- No delete route exists here, despite `customers.delete` being in the permission catalog.

## Access, tenancy, and shop scope

Feature `customers` gates the router. Usable permissions follow the shared
[access rulebook](../../packages/shared-types/src/access.ts), not role comments:
role/user grants minus user denies, disabled features and recursively missing prerequisites.

| Capability | Actual API guard / scope |
|---|---|
| List | `customers.list`, selected shop or accessible all-shops IDs. |
| Search | Either `customers.list` or `customers.detail`; tenant-wide, no shop middleware. |
| Create | `customers.create`, current single shop from `shopFilter`. |
| Detail | `customers.detail`; any shop of the tenant, on purpose: repeat customers buy in several shops. `canEdit` says whether this user may edit. |
| Edit | `customers.edit` **and** access to the customer's own shop (an assigned active shop; without `shop.switch`, only the current one), whichever shop the header shows. Otherwise 403. Guarantor fields also need `customers.view_guarantor_chain`. |
| Sales history | `customers.view_purchase_history`; tenant-wide by customer ID, no shop middleware. |
| Reliability | `installments.detail`, and not a restricted sales viewer (below); explicit tenant/customer filter, no shop middleware. |
| Installment history | Either `installments.list` or `sales.create_self_finance`, and not a restricted sales viewer; tenant-wide by customer ID. |

[Shop middleware](../../apps/api/src/middleware/shop-scope.ts) verifies the chosen shop, not the
customer's; reads by ID are deliberately not shop-isolated. Edit compares the customer's shop itself
instead of using `requireInView`, because a customer is often opened from another shop's screen.
[Prisma tenancy](../../apps/api/src/config/database.ts) filters/stamps tenant-owned models.

[Field access](../../apps/api/src/middleware/field-access.ts) strips phone/altPhone, Aadhaar and
guarantor-chain keys recursively under `/api/v1/customers` unless `customers.view_phone`,
`customers.view_aadhaar`, `customers.view_guarantor_chain` respectively. The last requires real-sale
access. The same guarantor permission guards `isGuarantor` in the register's customer lookup
(`/customer-search/customer-matches`). Rules match the route that was reached, not the typed address, so
a percent-encoded path cannot skip them.

### Sale details inside customer responses

One rule with the sales list and detail (2026-12-27), enforced by the API:

- **Without `customers.view_purchase_history`**, detail has no `saleRecords` at all.
- **Without `sales.view_real`**, detail (`saleRecords`) and sales history go through the sales
  [public projection](../../apps/api/src/modules/sales/sales.public-view.ts) (`toPublicSales`): a
  self-finance sale is a cash sale with the same fields as any other, with no EMI terms, interest,
  schedule, guarantor or notes. Company-finance and part-payment sales keep their real type and
  balance, exactly as in the sales list.
- **Cost** (`purchasePrice`) and its GST (`purchaseGstAmount`, from which the cost can be worked out)
  need `sales.section.purchase_price`, even for users who see real sales.
- **Installment history and reliability** return 403 to a restricted sales viewer: someone with
  `sales.list`, `sales.detail` or `sales.view_sanitized` but not `sales.view_real`. Collectors have
  installment permissions and no sales access, so they keep both summaries; the sales inside their
  customer detail still use the restricted projection.

Default field collectors can open permitted customer detail without a customer list; do not turn
the whole feature into a role-only “admin/accountant” contract.

## User workflows

1. Search/filter the customer list by name, phone or code and zone; choose a record or create one
   under a single selected shop.
2. Enter identity, contact and optional business/address fields. Link an existing guarantor
   where applicable or create the required identity separately. Missing guarantor fails with 404.
3. From sale creation, quick-search customers across the tenant's shops using name/mobile/code,
   ledger number or account-register number. Reuse an existing identity when appropriate.
4. Open details, permitted guarantor links, purchase history, register entries and reliability context;
   edit authorized fields. Missing records show a not-found/error state.
   Clearing a field and saving removes it; **Remove** drops the guarantor, **Change** picks another.
5. For register reconciliation, duplicates or shop moves follow
   [Customer Searching](customer-searching.md), not an undocumented customer merge endpoint.

## API contracts and data

Prefix `/api/v1/customers`; authenticated feature-gated JSON success/error envelopes, paginated list.

| Method and suffix | Contract |
|---|---|
| `GET /` | `page`, `pageSize`, `search`, `zone`; returns joined guarantor/creator/shop data subject to field stripping. |
| `GET /search?query=...` | Minimum two characters checked by controller; up to 20 newest matches across all tenant shops. Includes sales ledger and whitespace-normalized register account-number matching. |
| `POST /` | Validated create; 201, creator and current shop recorded. |
| `GET /:id` | Customer, guarantor chain, shop/creator, `canEdit`, and `saleRecords` for users with purchase-history access (real, or the restricted projection without `sales.view_real`). |
| `PUT /:id` | Partial update; fields equal to the stored value are ignored, changed ones validated. 400 names each field in `details`; 403 for another shop's customer; code/shop/creator preserved. |
| `GET /:id/sales` | Real sales plus product/shop/guarantor/company and schedule summary; the restricted projection (with product, shop and company) without `sales.view_real`. |
| `GET /:id/installment-history` | Lifetime totals, on-time/late/completed/active/absorbed/reschedule counts, delay metrics, financed/paid sums, `lifetimePaymentScore` and `lifetimePaymentRating`. |
| `GET /:id/reliability` | `ReliabilityMetrics`: `windowDays`, promise outcomes, broken EMI coverage count, outstanding, overdue count, average DPD, risk band. |

[Validation](../../apps/api/src/modules/customers/customers.validation.ts): name 1–200;
phone a 10-digit mobile starting with 6 to 9 (spaces, dashes, `+91` or a leading 0 are tidied away); alternate
phone the same, or a landline with its STD code; Aadhaar 12 digits; pincode 6 digits not starting with 0; GSTIN regex;
guarantor UUID; arbitrary dynamic-attribute record. Blank optional fields become null.
Zones are East, West, North, South, Delhi, Ghaziabad, Noida; blank becomes null.
Update fields are optional; explicit null clears supported nullable fields.

[Current risk computation](../../apps/api/src/modules/customers/customers.reliability.ts) uses
tenant installment settings (default 365 days) for promises and payments, but all customer
installments for outstanding/current counts. Cancelled promises do not count as made; replaced
ones count as made but not broken. Broken-EMI count sums coverage lengths, not unique EMI IDs.
An EMI is overdue (`activeOverdueEmiCount`) when its due date has passed and money is still owed on it, part paid
or not, worked out from the date rather than the stored status; replaced (`isRescheduled`) and absorbed
(`isClosed`) rows are left out.
Average days late (`avgDpdAtPayment`) counts each day an EMI was paid once, so a payment
split over several modes (one row each) weighs the same as a single one; part payments count too.
High risk is ≥3 broken-covered EMIs or ≥3 active-overdue rows; medium is ≥1; otherwise low.

## Web behavior

[App routes](../../apps/web/src/App.tsx) separately guard list/create/detail/edit.
[Hooks](../../apps/web/src/hooks/useCustomers.ts) use the shared API client; list supports
pagination/search/zone, quick search starts at two characters, mutations invalidate customer keys.
List keeps URL filters, debounces search and displays shop information in all-shops mode;
creation is disabled there until a single shop is selected.
The current form uses fixed fields and guarantor search; API `dynamicAttributes` support does not
mean this screen renders a DB-driven dynamic form. Detail masks returned Aadhaar to its last four
digits, conditionally presents guarantor links, and embeds the register section.
Without `customers.view_purchase_history` the history is not requested and the page says so instead of
showing "No sales recorded yet"; rows open the sale only with `sales.detail`. A phone the API left out
shows as "Hidden". The edit form sends only the fields the person changed, so values they
can't see (Aadhaar, phone, guarantor) are never overwritten; typing in a hidden field replaces it. Refused values
are listed in a dialog that jumps to the field. Edit is offered only when `canEdit`.
The API, not the screen, decides which sale details are sent.

## Mobile behavior and differences

Flutter is planned for all authorized tenant roles: customer search/detail, permitted create/edit,
guarantor/business fields and linked sales/register/reliability workflows, eventually matching
authorized web capabilities in stages. No Flutter screens or APIs were added.
Legacy [Expo collection types/hooks](../../apps/mobile/src/hooks/useCollections.ts) include customer
phone/address and guarantor context within collections; they are not general customer management.
Offline PII caching, document capture, local search and synchronization are open decisions, not
existing delivery commitments. A collector's permission to open customer detail must not imply
permission to list or edit all customers.

## Dependencies and cross-feature effects

[Sales](sales.md) uses customer and guarantor IDs; changing contact data affects historical linked
views. [Installment](installment.md) supplies promise-based reliability and collection contact context.
[Customer Searching](customer-searching.md) creates/matches identities, searches account numbers
and may move a customer's shop under its own entry/sale checks. Do not transplant its matching
rules into the general API without a decision.
Customer responses reuse the sales public projection: a new sensitive sale field must stay out of
`toPublicSale`, and a new cost field needs a `/api/v1/customers` rule in field access.

## Code and source references

- API [routes](../../apps/api/src/modules/customers/customers.routes.ts),
  [controller](../../apps/api/src/modules/customers/customers.controller.ts),
  [service](../../apps/api/src/modules/customers/customers.service.ts),
  [validation](../../apps/api/src/modules/customers/customers.validation.ts),
  [risk computation](../../apps/api/src/modules/customers/customers.reliability.ts).
- [Schema](../../apps/api/prisma/schema.prisma),
  [ID generation](../../apps/api/src/utils/id-generator.ts),
  [registration](../../apps/api/src/app.ts),
  [field restrictions](../../apps/api/src/middleware/field-access.ts).
- Web [hooks](../../apps/web/src/hooks/useCustomers.ts); list/form/detail links above.
- [Customer route tests](../../apps/api/tests/integration/customers.test.ts) (CU1–CU14),
  [customer privacy tests](../../apps/api/tests/integration/customers-privacy.test.ts) (CP1–CP8),
  [access tests](../../apps/api/tests/unit/access-rules.test.ts),
  [promise integration tests](../../apps/api/tests/integration/promises.test.ts).

## Verification and acceptance

2026-12-27: CP1–CP8 run the real HTTP routes with staff, collector, accountant and custom
permission sets: restricted detail/history, list/search/register lookup, refused summaries, unchanged
full access, cost and its GST, and percent-encoded paths. CU1–CU14 cover create and its number tidying and
checks, clearing fields, old imperfect values, guarantor loops, editing across shops, hidden guarantors,
list/search scope, history access, days late with a split payment, which EMIs count as overdue, and every
field saved on create and changed on edit, up to its full database length.
Checked in a browser the same day with made-up data in a separate database: list, detail, form (clearing,
removing a guarantor, refused values, another shop's customer), staff and no-phone views, and the sale screen's
risk banner, and creating a business customer, an inline customer and an inline guarantor with full addresses.
Not covered: All Shops mode, mobile widths.
Runtime acceptance should check:
- Tenant isolation across direct IDs/search; selected/all-shops list versus intentionally
  tenant-wide quick search and detail; edit limited to the user's own shops.
- Two-character search, ledger/account-number matches, shared family phone numbers and separate
  identities; sequential customer codes past 9999 and concurrent create conflicts.
- Phone/Aadhaar/guarantor stripping in nested responses and no self-finance disclosure to a
  sanitized viewer through either customer detail or sales history.
- Valid/invalid GSTIN/zone/guarantor, nullable clears, missing customer and absent permissions.
- Both reliability endpoints against known payment/promise data; partially paid future rows and
  disabled scheduler cases must not be silently treated as fresh risk calculations.

## Known gaps and next work

- No delete or merge for customers (a new feature, not started), despite `customers.delete` in the catalog.
- Reliability and history are tenant-wide by customer ID, except for a collector: they cover only the
  accounts assigned to them, and return 404 when none of the customer's accounts is.
- Customer-code allocation under concurrent creates needs runtime review.
- Two people editing the same customer at once: each save sends only its own changes, so they clash only on the same
  field, where the later save wins.

## Decisions and review checkpoint

2026-12-27 (owner-approved fix): customer responses follow the restricted sales view; cost and its GST
need the sale cost permission; installment summaries are refused to restricted sales viewers but kept
for collectors.
2026-12-27 (owner: "fix everything"; details chosen by the feature chat): finding and viewing customers stays
tenant-wide, editing needs the customer's own shop; only changed fields are checked; no self or looped guarantors;
a second phone may be a landline; Aadhaar is checked for 12 digits, not its checksum.

Checkpoint **2026-11-10**: API is source of truth; general customer identity, register matching and
two reliability contracts remain distinct. All-role Flutter parity is planned, not current Expo behavior.
[ADR-0001 amendments](../adr/0001-per-emi-overdue-installment-model.md) explain installment context,
but current calculations above follow executable source.
Coordinator owns `docs/features/checkpoints.json`; inventory/hashes were not edited here.
