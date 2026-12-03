# Products

## Purpose and scope

**Products** (`/products`, Inventory navigation) is physical-unit inventory: find stock,
inspect costs/specifications/history, correct a unit and start a sale or inter-shop transfer.
Stock normally enters through [purchases](purchases.md), not a standalone catalogue editor.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented, with scope/consistency gaps | [Routes](../../apps/api/src/modules/products/products.routes.ts) support unit/group/search reads, create/update, history, sellability and enrichment. No product-delete route. |
| Web | Implemented for browsing/editing | [List](../../apps/web/src/pages/products/ProductListPage.tsx), detail and edit routes; standalone create code exists but no `/products/new` route is registered. |
| Flutter | Planned, not implemented | Approved new target for all authorized tenant roles, eventual full web parity; Expo is legacy. |

Reviewed **2026-11-10**; source-reviewed, not runtime tested. API business rules remain shared
source of truth, including for future Flutter clients.

## Business rules and invariants

- A `Product` is one unit, with category, shop, optional supplier/purchase, serial, prices,
  warranty, dynamic attributes and status: `in_stock`, `sold`, `transferred`, `returned`,
  `damaged`. Quantity on the grouped list is a count of rows, not a mutable stock balance.
- Group key is `(shopId, categoryId, brand, modelNumber, status)`. Identical models in
  different shops/statuses remain separate.
- List filters search brand/model/serial case-insensitively. A full 15-digit search also
  matches `dynamicAttributes.imeiNumbers`; purchase-date filters require a linked Purchase.
  A category filter includes **every category under it at any depth** (by `path` prefix,
  2026-12-04; before, only immediate children).
- **The stock list opens on a category, not on everything** (2026-12-04, owner request). With
  no category in the URL it picks the first top-level category (tree order) that holds stock,
  from `GET /products/category-counts` (units per category id, shop-scoped, optional status);
  "All categories" is an explicit choice (`rootCategoryId=all`). The pickers show unit counts
  ("TV (12)") rolled up through sub-categories, and the Category column shows the full path
  ("TV › LED TV") so a sub-type no longer reads as a family of its own.
- With a category chosen, its details become columns: `GET /categories/:id/attributes
  ?includeSubcategories=true` returns the attributes of the category and everything under it,
  once per name. The first four are shown and the rest wait in the column picker (DataTable
  `defaultHidden`, remembered per browser in `table-prefs`' `shown` list). Brand and IMEIs are
  not columns. Each grouped row carries `specs`
  ([products.specs](../../apps/api/src/modules/products/products.specs.ts)): the value its units
  share, or the variants ("6 GB / 8 GB", then "+N more"). Tests: unit `product-specs.test.ts` (AA).
- Direct creation validates category and required active category attributes, optional
  supplier (it must be **the product's shop's** supplier — suppliers are per shop since
  2026-11-15) and positive prices. Missing selling price falls back to MRP/cost
  and sets `dynamicAttributes.priceNotSet`.
- Updates check serial duplication within category, category existence, a **newly chosen**
  supplier belonging to the product's shop (an unchanged one may be another shop's — a
  transferred unit keeps who first sold it) and adjust
  warranty expiry from original creation date. Direct creation sets warranty from now.
  These are inventory-date calculations, not a promise of sale-date warranty commencement.
- **A purchase's units are these product rows** (`Product.purchaseId`); there is no separate
  purchase-line table. Correcting a unit (serial, IMEI, colour, model…) therefore changes what
  its purchase shows, and the web re-reads purchases after a product save. Editing does not
  touch the bill's totals, which stay as the supplier billed (2026-12-04). Edit is offered per
  unit in the stock list's expanded rows, on the product page and on each purchase row
  (`products.edit`); saving returns to wherever the edit was opened from. On edit an emptied
  text/number field is sent as `null` and clears the value; a blank price is left unchanged.
  The product detail response carries `purchase.invoiceNumber` for the "came on purchase"
  note.
- **Every edit is in the unit's history** (2026-12-04). A save that changes anything writes one
  `edited` audit-trail row, in the same transaction, with who did it and one line per change
  ("Serial number: none → SN123", "IMEI Numbers: … → …", "Category: Smartphone → Tablet");
  a save that changes nothing writes nothing.
  [products.changes](../../apps/api/src/modules/products/products.changes.ts) builds the lines.
  Only the category's own attributes are compared, so bookkeeping keys (`needsReview`,
  `mrpSuggestion`…) add no noise. History is visible with `products.audit_trail`, wider than
  `products.view_dp` / `products.view_distributor`, so cost price, supplier and notes are
  recorded as "changed" without values. Tests: unit `product-changes.test.ts` (Z).
- **Re-filing a whole model** (2026-12-04): the stock list's row menu has **Change category**
  (`products.edit`), calling `POST /products/refile-model { fromCategoryId, toCategoryId, brand,
  modelNumber }`. Every unit of that brand + model (case-insensitive) in that category moves —
  any status, in every active shop the person is assigned to — with one `edited` history row
  each, and `import_item_classifications` rows for the same brand/model/category are pointed
  at the new category as `decidedBy: 'user'`, so the next purchase sheet files it there.
  Attributes filled for the old category stay on the unit. Tests: integration
  `category-move.test.ts` (M2, M4, M5).
- `can-sell` currently means only `status === 'in_stock'`; it is not sale validation,
  customer approval or stock reservation.
- Enrichment fills blank researchable specifications only, excludes per-unit identifiers,
  never changes prices, and stores an MRP suggestion for human review. It requires
  `OPENAI_API_KEY`; otherwise the API explains that lookup is disabled.
- **Product type → Brand → Model catalog** (owner request 2026-11-13): `CatalogBrand`
  (a make under one type, keyed `brandKey(canonicalBrand(name))`) and `CatalogModel` (a model
  of that make, keyed `modelKey`) feed the Brand and Model dropdowns of the product, purchase
  and Customer Searching forms. A type's list covers its **family** — the type, its parents and
  its sub-types (Refrigerator ↔ Refrigerator › Deep Freezer), never siblings (Cooler shows only
  cooler makes). Lists suggest; typing a new value is allowed and it **joins the catalog when
  saved** (`catalogService.learn`, called by product create/update, purchase create and register
  create/update/import). Cells naming several makes (`TRUFAST, LUMINOUS`) and non-makes in
  `NOT_BRANDS` (LED, W/M, 2 BRAND…) are never added. Entries and products keep brand/model as
  text; the catalog is only the suggestion source.
- Misspelt makes are one make: `BRAND_ALIASES` in
  [brand-names.ts](../../packages/shared-utils/src/brand-names.ts) maps known variants
  (WHIRLPHOOL/WHIR → WHIRLPOOL, SAM → SAMSUNG…, list agreed with the owner 2026-11-13).
  Product brands keep what was typed; the catalog and lookups match through the alias key.

## Access, tenancy, and shop scope

- Menu/page: `nav.products` / `products.list`; feature `products`.
- Detail/edit/create/history: `products.detail`, `products.edit`, `products.create`,
  `products.audit_trail`. Enrichment uses `products.edit`.
- Server field rules under the product API strip dealer-price fields without
  `products.view_dp`, margin/profit fields without `products.view_margin`, and supplier
  identity without `products.view_distributor`.
- List also accepts `transfers.initiate`; search and can-sell allow relevant
  `sales.create_full_payment`, `sales.create_partial_with_promise`,
  `sales.create_self_finance`, `sales.create_company_finance` permissions.
- All product routes run authentication and `shopScope`. List/group/search and enrichment
  explicitly honor accessible single/all-shop scopes; creation uses the active shop.
  **By-ID detail/update/history/can-sell services query by ID only**, without applying
  shopFilter. Middleware validates the selected shop, not record ownership.
- Tenant isolation is provided by the Prisma extension, separately from shop checks.
  Effective permissions and feature prerequisites, not role names, decide access.

## User workflows

1. Browse category/subcategory, status, purchase-date/FY range or search at least three
   characters. Expand a grouped model to see units and choose a particular serial/unit.
2. Open detail for attributes, HSN/category, prices, supplier/purchase and audit timeline.
3. Edit permitted fields; recover from missing required data, category/supplier errors or
   duplicate serial conflict without treating a failed save as a stock change.
4. Fetch specifications on demand and review suggestions; manually complete details when
   lookup is unavailable. Batch enrichment is also reachable after purchase import.
5. Sell or transfer an in-stock unit through the corresponding feature. In the grouped
   list All Shops disables these writes until a single shop is selected.

## API contracts and data

Prefix `/api/v1/products`; standard success/error envelopes, paginated list/group responses.

| Method/path | Contract |
|---|---|
| `GET /`, `GET /grouped` | Pagination; categoryId, status, brand, search, dateFrom/dateTo. Grouped response includes quantity, price ranges and missing-detail counts. |
| `GET /search?query=...` | Cross-category search; controller requires at least three characters. |
| `POST /` | categoryId, brand/model, positive MRP/cost, optional selling price, serial, supplier, warranty and dynamic attributes. |
| `GET /:id`, `PUT /:id` | Unit detail and partial field update; update also accepts status. |
| `GET /:id/history`, `GET /:id/can-sell` | Audit entries / basic status-based eligibility. |
| `POST /:id/enrich` | Fill missing model specifications; return lookup outcome/suggestions. |
| `GET /enrich/batch/:batchId`, `POST /enrich/batch/:batchId` | Import-run progress and enrichment passes; optional limit 1–50, refresh. |

Lookup helpers (`/api/v1/lookup`, any authenticated user; tenant-scoped by the Prisma extension):

| Method/path | Contract |
|---|---|
| `GET /brands?categoryId=` | Makes for the type's family: catalog brands, the type's `brand` attribute options and makes on stock; one per alias key, A–Z. `[]` without a type. |
| `GET /models?categoryId=&brand=` | Model numbers of that make (matched through the alias key) within the type's family: catalog models plus stock models; A–Z. `[]` without a type or brand. |

Models: `Product`, `ProductCategory`, category attributes, `ProductAuditTrail`, `Purchase`,
`Distributor`, `Shop`, `PurchaseImportBatch`, `CatalogBrand`, `CatalogModel` (migration
`20261112195544_add_brand_model_catalog`; deleting a type cascades its catalog rows). Prisma money is Decimal and usually serialized
as strings; UI code converts for arithmetic/formatting.

## Web behavior

- `/products/:id` requires detail permission; `/products/:id/edit` requires edit permission.
  [ProductAddPage](../../apps/web/src/pages/products/ProductAddPage.tsx) serves edit despite
  its name and retains an otherwise unregistered create branch.
- List stores filters in URL parameters (`rootCategoryId`, `subCategoryId`, `statusFilter`,
  `searchText`, dates, page), debounces search and uses the common DataTable.
- Grouped rows show missing pricing/details, expandable physical units and a unit picker.
  A unit counts under "specifications to fill in" when it has no specification attributes
  **or** lacks a required, non-checkbox attribute of its category (brand and IMEIs excluded;
  computed at read time, 2026-11-15, so filling the field clears it)
  before selling/transferring. All Shops adds shop context.
- Detail requests history even when the caller lacks its separate permission. Server
  denial remains authoritative; a permission-restricted timeline is not proof of no history.
- [useProducts.ts](../../apps/web/src/hooks/useProducts.ts) also fetches category tree and
  attribute definitions. Category administration belongs to Settings, not this stock list.
- Brand and Model on the edit form are type-or-pick dropdowns
  ([BrandInput](../../apps/web/src/components/BrandInput.tsx),
  [ModelInput](../../apps/web/src/components/ModelInput.tsx), both on the shared
  [SuggestInput](../../apps/web/src/components/SuggestInput.tsx)): a compact list that narrows
  as you type (matches at the start first, 50 rows shown, "Showing 50 of N — type to narrow"),
  keyboard support, and a note when the typed value is new. Model waits for a type and a brand.
  They work with react-hook-form's `register(...)`. Saves invalidate the `['lookup']` queries.

## Mobile behavior and differences

Proposed Flutter workflows: scoped search/grouped stock, unit detail/history, authorized
correction, specification review and hand-off to sale/transfer. Full authorized web parity
is the destination, not an implemented release. Camera/barcode UX, rollout order and local
caching are open; offline writes/background synchronization are not implemented claims.

## Dependencies and cross-feature effects

- [Purchases](purchases.md) creates units, pricing placeholders and import provenance.
  [Transfers](transfers.md) retains the source unit and clones a new destination unit.
- [Distributors](distributors.md) merge/delete can reassign/remove stock under guards.
  [Dashboard](dashboard.md) values in-stock units at selling price.
- Sales must revalidate stock; `can-sell` alone cannot protect concurrent writes.
  Dynamic form/category definition changes affect required attributes and import behavior.

## Code and source references

- API [routes](../../apps/api/src/modules/products/products.routes.ts),
  [controller](../../apps/api/src/modules/products/products.controller.ts),
  [service](../../apps/api/src/modules/products/products.service.ts),
  [validation](../../apps/api/src/modules/products/products.validation.ts),
  [enrichment](../../apps/api/src/modules/products/products.enrich.ts).
- Web [pages](../../apps/web/src/pages/products),
  [hook](../../apps/web/src/hooks/useProducts.ts), [route registration](../../apps/web/src/App.tsx).
- [Schema](../../apps/api/prisma/schema.prisma),
  [field restrictions](../../apps/api/src/middleware/field-access.ts),
  [access prerequisites](../../packages/shared-types/src/access.ts),
  [module registration](../../apps/api/src/app.ts), [context](../CONTEXT.md).
- Existing [enrichment unit tests](../../apps/api/tests/unit/product-enrich.test.ts).
- Catalog: [service](../../apps/api/src/modules/catalog/catalog.service.ts),
  [lookup routes](../../apps/api/src/modules/lookup/lookup.routes.ts),
  [brand names](../../packages/shared-utils/src/brand-names.ts),
  [lookup hooks](../../apps/web/src/hooks/useLookup.ts),
  [one-off backfill](../../apps/api/prisma/seed/build-brand-catalog.ts),
  [unit tests](../../apps/api/tests/unit/brand-names.test.ts).

## Verification and acceptance

2026-11-13 (catalog): `npm run test --workspace=apps/api` — 25 files, 352 tests passed,
including unit `brand-names.test.ts` (aliases, several-make cells, W/M kept whole, catalog
eligibility) and integration CS26 (type family, alias-matched models, learning on create/edit,
no duplicate model by spelling). Web `tsc -p tsconfig.app.json` passed. Browser check against the
dev server: product edit (Gas Stove) offered GLEN, INTEX, LIVE ELVA, LIVGUARD, LIVPURE and the
picked brand's models; the product was not saved. Purchase-form model search was type-checked
only, not exercised in a browser.

Earlier: source inspection only. Targeted existing command:
`npm run test --workspace=apps/api -- tests/unit/product-enrich.test.ts`.
Acceptance needs: shop/tenant separation including by-ID paths; denied cost/supplier/history;
full IMEI lookup; grouped-unit selection; duplicate serials; missing attributes; pricing
placeholders; disabled enrichment and preservation of entered values; sold/transferred units
refusing sale/transfer; purchase-date filters excluding unlinked stock.

## Known gaps and next work

- No standalone create route or delete API/UI; do not infer them from page/hook names.
- Product serial is indexed, not uniquely constrained in schema. Direct create lacks the
  duplicate check present in update/purchase creation.
- Update accepts arbitrary allowed inventory statuses and does not repeat required-attribute
  validation or add a general edit audit entry. Initial create and audit are separate writes.
- By-ID shop ownership is not enforced by the inspected service paths. Field stripping is
  API-prefix-specific: the product rule does not automatically protect nested product costs
  returned from other modules.
- Not all detail actions share the grouped list's All Shops write guard. Flutter is absent.

## Decisions and review checkpoint

2026-11-10: document physical-unit identity, implemented entry paths and scope gaps explicitly.
Flutter is approved for all authorized tenant roles with eventual web parity through the same
API. No checkpoint inventory/hashes were edited in this source-only documentation pass.

2026-11-13 (owner): Brand and Model are dropdowns tied to the product type (type → brand →
model) on the Customer Searching (web + phone), purchase and product forms; new values are
allowed and added when saved; misspelt register makes were merged and the entries corrected
(`build-brand-catalog.ts --apply`: 1,296 entries, 259 spellings; catalog 253 brands and 1,024
models for the main tenant). Ambiguous spellings (`LIV`, SAVITA, SUNITA, ASHU, SADI) were left.
