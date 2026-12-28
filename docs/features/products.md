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

Reviewed **2026-11-10**; by-ID access, history and the specification fields re-reviewed and tried in a
browser **2026-12-27**. API business rules remain shared
source of truth, including for future Flutter clients.

## Business rules and invariants

- A `Product` is one unit, with category, shop, optional supplier/purchase, serial, prices,
  warranty, dynamic attributes and status: `in_stock`, `sold`, `transferred`, `returned`,
  `damaged`. Quantity on the grouped list is a count of rows, not a mutable stock balance.
- Group key is `(shopId, categoryId, brand, modelNumber, status)`. Identical models in
  different shops/statuses remain separate.
- List filters search brand/model/serial and the invoice a unit came on (2026-12-27),
  case-insensitively. A full 15-digit search also
  matches `dynamicAttributes.imeiNumbers`; purchase-date filters require a linked Purchase.
  A category filter includes **every category under it at any depth** (by `path` prefix,
  2026-12-04; before, only immediate children).
- **The stock list opens on the category last chosen there, else on every category** (owner,
  2026-12-28; from 2026-12-04 it opened on the first one with stock, which was arbitrary because most
  top-level types share display order 0). The category and sub-category picked by hand are kept in
  the browser under `saved-filters:products:<shop name>:<user id>` (each shop has its own, and so does
  All Shops; owner, 2026-12-29) by
  [useSavedFilters](../../apps/web/src/hooks/useSavedFilters.ts), which other screens can use with a
  screen name of their own. Switching shop on the page brings up that shop's category; renaming a
  shop starts it afresh. They apply only when the address has no filters, so a link is never
  narrowed by them; choosing All categories or Clear filters forgets them, and a saved category that
  is no longer on the list counts as all. An older link's `rootCategoryId=all` still works. The
  pickers show unit counts ("TV (12)") rolled up through sub-categories, from
  `GET /products/category-counts` (units per category id, shop-scoped, optional status), and the
  Category column shows the full path ("TV › LED TV") so a sub-type no longer reads as a family of
  its own.
- **A search covers every category unless one is chosen** (2026-12-27). In a chosen category with
  nothing to show, the page says how many models there are elsewhere and offers **Show all categories**. After
  importing one invoice, **See its products** opens the list on that invoice.
- With a category chosen, its details become columns: `GET /categories/:id/attributes
  ?includeSubcategories=true` returns the attributes of the category and everything under it,
  once per name. The first four are shown and the rest wait in the column picker (DataTable
  `defaultHidden`, remembered per browser in `table-prefs`' `shown` list). Brand and IMEIs are
  not columns. Each grouped row carries `specs`
  ([products.specs](../../apps/api/src/modules/products/products.specs.ts)): the value its units
  share, or the variants ("6 GB / 8 GB", then "+N more"). Tests: unit `product-specs.test.ts` (AA).
- Direct creation needs one shop chosen (400 in All Shops). It validates category and required active
  category attributes (never `brand`, which is a field of the unit), optional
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
- **A product type under another name is the same type** (2026-12-06): `CATEGORY_ALIASES` in
  [category-names.ts](../../packages/shared-utils/src/category-names.ts) does for types what
  `BRAND_ALIASES` does for makes — Almirah ↔ Wardrobe, Fridge ↔ Refrigerator, Mixie ↔ Mixer
  Grinder, Silai Machine ↔ Sewing Machine. Matching is two-way, so whichever of the two names
  a tenant happens to use is the one reused. The list is deliberately short: a duplicate
  category is visible and can be merged, while a wrong synonym files two different products in
  one place unnoticed, so near-misses (OTG vs microwave, earphones vs earbuds, immersion rod vs
  geyser) are excluded and asserted as separate in tests.
- **Categories are one list, chosen and added the same way everywhere** (2026-12-06). There are
  two pickers over the one `['categories']` cache: the many-level
  [CategoryCascader](../../apps/web/src/components/CategoryCascader.tsx) for forms with room
  (product add/edit, purchase create, re-file a model) and the single-select
  [CategorySelect](../../apps/web/src/components/CategorySelect.tsx) for table rows and compact
  forms (the purchase import's Identify rows, its per-invoice item editor and its "Choose a
  category for these product types" panel). Both offer adding a type on the spot — "+ Add a new
  category…" at the foot of `CategorySelect`, "New type" beside the cascader — only when the
  caller allows it and the user holds `categories.create`, through the one
  [AddCategoryDialog](../../apps/web/src/components/AddCategoryDialog.tsx). Creating invalidates
  the cache, so the new type is offered on every other screen and in Category Manager at once.
  Filters (stock list, bank) do not offer it: there a missing type means nothing was bought.
- The dialog warns when the name typed is **already on the list under that or another name**
  (`sameCategoryName`, checked against the whole tree, not just the chosen parent): typing
  "Almirah" shows "Already on the list as Furniture › Wardrobe". It warns rather than blocks.
  Callers that can take an existing category pass `onUseExisting` and get a "Use …" button
  (CategorySelect, the cascader — which then shows that category's own path — and Customer
  Searching's items table); the unbilled purchase form does not, since an existing billed type
  would not become an unbilled one, and there it only warns. During a purchase import the page
  provides `CategoryPurchaseModeContext`, so a type added while importing an unbilled sheet is
  marked as bought without a bill.
- Category attributes are the **specification** of a type, never its brand, model number,
  serial number or colour: those four are columns on every `Product` and appear on the form
  whatever the category. A `brand` attribute only duplicates the column, which is why
  `DynamicAttributeFields` shows "No additional fields for this category" when `brand` is all a
  category has. Attributes added for imported types are **not required**, because a purchase
  register often does not state them and a required field would block the import or force a
  guess.

### Keeping the taxonomy in one row per type

Importing purchase registers creates a category whenever the classifier finds no existing one
that fits, so a tenant's tree drifts: one product type ends up filed in several places and no
report over it adds up. Three one-off scripts maintain it; each takes a tenant slug, prints its
plan, changes nothing without `--apply`, and is safe to re-run.

| Script | What it does |
|---|---|
| [merge-duplicate-categories.ts](../../apps/api/prisma/seed/merge-duplicate-categories.ts) | Folds a named set of duplicates into one survivor: repoints products, `import_item_classifications` and `distributor_categories`, then deletes the loser. Renames rather than recreates where it can, so ids and the answers pointing at them survive. Re-parenting goes through `categoriesService.update`, which is what keeps `level`, `path` and the parent's `isLeaf` in step. |
| [category-attributes.ts](../../apps/api/prisma/seed/category-attributes.ts) | Adds the specification fields a type was missing, skipping any attribute already on it. |
| [check-category-synonyms.ts](../../apps/api/prisma/seed/check-category-synonyms.ts) | Read-only. Reports any two categories that now read as the same type, and how a supplier's wording would be placed. Worth running after an import. |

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
  Detail, update, history, can-sell and enrich use `requireInView` (2026-12-27): a unit of a shop
  outside the view is 404. Re-filing a model still covers every shop the person works in.
- A unit's history is only given by `GET /:id/history` (`products.audit_trail`); until 2026-12-27
  the detail response carried it too, whoever asked.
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
- Detail asks for the history, and shows its panel, only with `products.audit_trail`.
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
- Taxonomy upkeep: [category synonyms](../../packages/shared-utils/src/category-names.ts),
  [merge duplicates](../../apps/api/prisma/seed/merge-duplicate-categories.ts),
  [category attributes](../../apps/api/prisma/seed/category-attributes.ts),
  [synonym check](../../apps/api/prisma/seed/check-category-synonyms.ts),
  [sibling-clash tests](../../apps/api/tests/unit/category-duplicates.test.ts). The synonym
  layer is applied in purchases' [category placement](../../apps/api/src/modules/purchases/category-placement.ts)
  and covered by [its tests](../../apps/api/tests/unit/category-synonyms.test.ts).

## Verification and acceptance

2026-12-27: [purchases-access.test.ts](../../apps/api/tests/integration/purchases-access.test.ts)
covers by-ID shop view, history permission and required details (S2, S5, H1, R1). In a browser with
made-up data, the new Iron and Wardrobe fields were shown on the purchase forms; an Iron's were
saved, edited on the product form and written to the unit's history.

2026-12-06 (taxonomy): `npx vitest run tests/unit` — 24 files, 304 tests passed, including the
new `category-synonyms.test.ts` (two-way matching, synonyms carrying extra words, near-misses
kept separate, acronyms left in capitals) and the existing `category-placement.test.ts`, which
caught an acronym rule that turned "DEEP freezer" into "DEEP Freezer". `npx tsc --noEmit` in
apps/api: 0 errors. `npm run build --workspace=apps/web` passed.

Run against the development database for the main tenant: duplicates folded 63 categories to 55
and 38 top-level to 29, with no orphaned products or classifications and 1,013 stored
classifications intact; Star Electronics 34 to 33. Re-running either script then reported
nothing to change. 71 specification fields were added over 25 categories, taking the leaf
categories that show "No additional fields" from 45 to 5 — the 5 being the invoice lines that
are not product types. `check-category-synonyms.ts` reports no remaining same-meaning pair in
either tenant, reuses all 22 probe spellings and still proposes Pressure Cooker, OTG and Air
Fryer as new.

The fields were first saved through the forms on 2026-12-27 (above).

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
  validation. (Every edit does write a history row.) Initial create and audit are separate writes.
- Field stripping is
  API-prefix-specific: the product rule does not automatically protect nested product costs
  returned from other modules.
- Not all detail actions share the grouped list's All Shops write guard. Flutter is absent.
- Five categories came off invoice lines and are not product types the shop stocks — Scissors,
  Handbag, Dinner Set, Security Kit, Information Technology Software. They are the only leaf
  categories asking for no details. **They are not all unused** (development database,
  2026-12-27): Scissors holds 24 units in stock, and Security Kit, Dinner Set and Handbag are the
  types of 14 lines on invoices waiting under review. Only Information Technology Software looks
  free to remove, awaiting an owner decision.
- **`Small Appliances` is still on, nearly empty.** Its three types are top-level (see Decisions).
  One unit (an LG microwave oven) and ten saved import answers (hair dryers, trimmers, a kettle…)
  are filed on it directly, because no better type exists. Once those types are added and the unit
  re-filed, running `flatten-small-appliances.ts` again switches it off.
- The specification fields for thin categories (Earbuds, Microphone, Water Jug, Home Theatre —
  two or three stored item names each) are domain judgement rather than evidence from stock,
  and the option lists are standard Indian sizes rather than this shop's. No attribute is
  required yet; tighten in Category Manager once the data is reliably there.
- Nothing stops a category's attributes drifting from what the sheet importer can fill: the
  importer writes `dynamicAttributes` by attribute name, so renaming an attribute orphans the
  values already stored under the old name.

## Decisions and review checkpoint

2026-11-10: document physical-unit identity, implemented entry paths and scope gaps explicitly.
Flutter is approved for all authorized tenant roles with eventual web parity through the same
API. No checkpoint inventory/hashes were edited in this source-only documentation pass.

2026-11-13 (owner): Brand and Model are dropdowns tied to the product type (type → brand →
model) on the Customer Searching (web + phone), purchase and product forms; new values are
allowed and added when saved; misspelt register makes were merged and the entries corrected
(`build-brand-catalog.ts --apply`: 1,296 entries, 259 spellings; catalog 253 brands and 1,024
models for the main tenant). Ambiguous spellings (`LIV`, SAVITA, SUNITA, ASHU, SADI) were left.

2026-12-06 (owner): duplicate product types are merged rather than left side by side, and the
survivor keeps the clearer retail name (Air Cooler over Desert/Evaporative, Cooktop over
Induction/Infrared, Water Dispenser over Water Cooler, Furniture › Wardrobe over Almirah);
Deep Freezer belongs under Refrigerator. Synonyms are recognised so the merge does not have to
be repeated after each import. Specification fields were taken from the shop's own supplier
wording rather than from generic product knowledge, and left optional. Removing non-product
categories is still open (see Known gaps for what each holds).

2026-12-27 (owner, confirming 2026-11-11): Iron, Mixer Grinder and Water Purifier are top-level
types. The November move had never been applied to the main tenant's development database; it was
applied on 2026-12-27 (868 units kept their type and details). The starter data now creates the three
at the top level, and leaves an older database's copies where they are.
