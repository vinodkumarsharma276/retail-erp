# Purchases

## Purpose and scope

**Purchases** (`/purchases`, Inventory navigation) records supplier invoices and goods
bought without a bill, creates physical inventory, imports registers and records invoice
payments. [Distributors](distributors.md) owns supplier-wide settlement/advances;
[products](products.md) owns the resulting unit inventory.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented, with consistency gaps | Billed/unbilled creation, import, header editing, payment and guarded deletion in [routes](../../apps/api/src/modules/purchases/purchases.routes.ts). |
| Web | Implemented | List, new-purchase choice/wizard, import, detail, header-edit/payment/delete dialogs. |
| Flutter | Planned, not implemented | Approved new client for all authorized tenant roles with eventual full web parity; Expo is legacy. |

Reviewed **2026-11-10** against source; access, totals, payment and entry paths re-reviewed, tested
and tried in a browser on **2026-12-27**. The shared API remains the business/data source of truth.

## Business rules and invariants

- Billed create writes Purchase, one Product per item, purchase audit entries and supplied
  category links in one transaction. A bill already on file (next rule) and repeated serials are refused.
  Required category attributes must be populated, except `brand`: some types list it among
  their details to feed the brand dropdown, but the brand itself is a field of the unit
  ([required-attributes](../../apps/api/src/modules/products/required-attributes.ts), shared by
  billed, unbilled and product create).
- **A billed purchase's goods value (`totalAmount`) must match its units' costs** (2026-12-27).
  A difference up to ₹1, or a paisa a unit when that is more, is rounding; beyond it the request
  is refused (400) naming both figures. Unit costs may be from before the discount or already
  have it taken off, as an imported bill's do. Editing checks a total only when it changes.
- What is owed on a bill is recalculated only when a figure changes. The edit form sends every
  figure, and an imported bill's printed total can be a few paise off its parts, so a change to
  the notes alone leaves `netAmount` as it was.
- **Billed header arithmetic is `netAmount = totalAmount - discountAmount + gstAmount`.**
  Do not add tax again to an already tax-inclusive UI total. This header contract differs
  from per-unit GST-inclusive prices and must be preserved when building another client.
- **One supplier invoice is recorded once, and never changed by a second copy of it** (owner,
  2026-12-27). One rule, [purchases.duplicates](../../apps/api/src/modules/purchases/purchases.duplicates.ts),
  serves a bill typed in, scanned, imported or renumbered:
  - Same supplier + same number + same financial year (April–March) = **duplicate**, refused: 409 with
    the recorded bill as `duplicate`, or `skipped` with `duplicateOf` in an import. The recorded bill,
    its units and its supplier are untouched.
  - Same supplier and number in **another financial year**, or the same number and date under **another
    supplier**, is only **possible**: it is pointed out and can be saved. Many suppliers restart their
    numbers each April. For goods without a bill the number is the shop's own, so another supplier's
    counts whatever the date.
  - Numbers are compared by `invoiceNumberKey` (shared-utils): capitals, separators and leading
    zeros are ignored (`GST/0045` = `gst-45`; Excel drops the zeros), but not where one part ends
    (`1/11` ≠ `11/1`).
  - Only the shop's own bills count. The supplier is locked before the last check, so two people
    saving one bill at the same moment record it once. It is not a database constraint: merging two
    suppliers can still bring two bills with one number together.
- Unbilled purchases are real supplier stock with `billed=false`, zero GST, total from unit
  costs and a generated type-series invoice. MRP/selling price can be omitted; placeholder
  values and `priceNotSet` track unpriced goods.
- Invoice numbering is **tenant + category**, despite “shop” wording in some comments:
  `PurchaseInvoiceSeries` has no shopId. Prefixes are unique per tenant, numbering advances
  inside the purchase transaction and must first be started/corrected. A number already on a
  purchase without a bill (an imported sheet's `FURN1`) is passed over.
- Supplier advances for the same shop/supplier are consumed oldest-first against oldest open
  bills by ordinary create/unbilled/import paths. Settled bills are excluded.
- A payment on one invoice adds to what is already paid and sets paid/partial/pending. Since
  2026-12-27 it takes no more than the invoice still owes: the rest becomes the shop's supplier
  advance and is used on that supplier's other open bills. Payment, edit and delete first lock the
  supplier's account ([distributors](distributors.md)), so two at once both count. `settled` means clearing
  deliberately left nothing paid and nothing owed; these bills refuse further payments.
- Delete removes purchases, products, their audit trails and payment rows. It refuses units
  referenced by real/sanitized sales or **any** transfer, non-in-stock units, or positive
  amountPaid. A cancelled-transfer reference still prevents deletion.

## Access, tenancy, and shop scope

- Menu `nav.purchases`; feature `purchases`; list/detail/create/edit/delete permissions are
  `purchases.list`, `.detail`, `.create`, `.edit`, `.delete`.
- Separate permissions: `purchases.create_unbilled`, `purchases.record_payment`,
  `purchases.view_pending_amount`. Create/edit/unbilled require `distributors.list` through
  [access prerequisites](../../packages/shared-types/src/access.ts).
- **Every route that reads or writes purchases runs `shopScope`** (2026-12-27). Lists, import history
  and the invoice-number check cover the header shop, or in All Shops the shops the person works in.
  Detail, header update and payment use `requireInView`: a purchase of a shop outside the view is
  404. Billed, unbilled and imported purchases are all refused in All Shops (400).
- The old `?allShops=true` exception for the `admin` role name is gone.
- **Sheets follow the permission for their kind** (2026-12-27,
  [sheet-access](../../apps/api/src/modules/purchases/sheet-access.ts)): billed sheets need
  `purchases.create`, sheets of goods bought without a bill `purchases.create_unbilled` — to save,
  check, import, open, set aside or discard. "Under review" lists only the kinds the person may
  import, and a saved sheet cannot be sent as the other kind (409). Identifying items is open to
  either.
- Classification and numbering endpoints are tenant-wide. Prisma enforces tenant isolation.
  `purchases.view_pending_amount` hides a list column in web; the inspected server field
  middleware has no equivalent purchase-response redaction.

## User workflows

1. Browse/filter invoices or search an invoice number. Select one shop before recording goods.
2. `/purchases/new`: choose billed versus without-a-bill, optionally with a supplier preset.
   The billed wizard has four steps: **Select Distributor → Invoice Details → Add Products
   → Review**. Invoice scanning can populate the draft; inspect results before save.
3. Enter category, brand/model, cost and serials or quantity; multiple serials/quantity
   expand into individual units. Fix duplicate invoice/serial or missing-attribute errors.
4. For unbilled stock, select an enabled product type and initialize its number series if
   necessary, then record supplier/date/items without supplier bill/GST fields.
5. `/purchases/import`: upload/read a sheet — it is **saved at once** and the address becomes
   `/purchases/import/:draftId`, so a refresh or a later visit resumes the same step (identify
   or review) with every answer; **Purchases › Under review** lists each waiting invoice
   (opens its review on that invoice) and one card per sheet (continue / discard). If that
   save fails, the page says so and **tries again** — from the warning's **Try again**, and on
   its own before the next check or import — so importing one invoice also keeps the rest
   (2026-12-04: a sheet read while `purchase_import_drafts` was missing was never saved and was
   lost on leaving the page). Re-uploading a sheet is safe: invoices already on file show as
   `recorded`, not pending. Map when
   needed, identify items (unfinished items
   no longer block the step; **Check the invoices** sits above and below the table), then
   review — the whole sheet, or one invoice via its heading's **Review & import** (the review
   then shows only that invoice, with **Show all** to return). Each invoice on the review is self-contained:
   decide its supplier (link a look-alike, or **Add as new distributor** — the standard
   distributor form pre-filled from the sheet, with its duplicate checks; an invoice whose
   supplier is not on file cannot be imported — or tick fields to replace on file),
   check every product's category details and per-unit IMEIs, edit them or fill them from the
   web, and **Import** that invoice on its own — or **Import all ready** at once. Opened on its
   own, an imported invoice shows a confirmation with **Open in Purchases** (the list searched
   by its invoice number and supplier, so an old date still shows), **Next invoice** (the next
   one still waiting in that sheet) and **All imports under review**. Already
   recorded invoices are skipped; **Finish** shows the outcome of everything imported.
6. `/purchases/:id`: inspect units/payment history, edit header, record payment or delete
   after confirmation. The update API does not edit invoice line items.

## API contracts and data

Prefix `/api/v1/purchases`; success/error and paginated envelopes follow shared helpers.

| Method/path | Purpose / permission |
|---|---|
| `GET /` | Paginated list: distributorId, dates, paymentStatus (one, or several comma-separated, e.g. `pending,partial`), search, source; `purchases.list`. |
| `GET /check-invoice` | `invoiceNumber`, optional `distributorId`, `invoiceDate` → `{ duplicate, possible }`, each a recorded bill (id, number, date, supplier, net, units, who entered it and when) or null; shops in view; create **or** edit. |
| `POST /` | Billed header and nonempty items; create. |
| `POST /unbilled` | Supplier, seriesCategoryId, date, nonempty items; create_unbilled. No client invoice number. |
| `GET /unbilled-types`, `GET /unbilled-series`, `PUT /unbilled-series` | Type/series state and `{ categoryId, prefix, startNumber }`; create_unbilled. |
| `GET /:id`, `PUT /:id` | Detail / header fields only; detail / edit. |
| `POST /:id/payments` | Positive amount, paymentMode/date, optional reference/notes; record_payment. Returns `{ payment, advanceAmount, purchase }`; `payment` is null when the invoice owed nothing and all of it became an advance. |
| `POST /delete` | `{ ids }`, 1–200 UUIDs; delete. |
| `POST /import/preview`, `POST /import` | Up to 20,000 mapped rows, 25 MB request; the sheet's kind (see Access). Also `distributorChoices` (sheetKey → id of a supplier on file), `distributorOverwrites` (supplier id → fields), and for commit `invoiceKeys` + `batchId`. |
| `POST /import/classify`, `POST /import/lookup` | Item identity / on-demand specifications; create or create_unbilled. Classify accepts optional `hsnCodes` (item name → sheet HSN). |
| `PUT /import/classifications`, `DELETE /import/classifications` | Remember/forget classification answers; create or create_unbilled. |
| `GET /import/batches` | Import history; list. |
| `POST /import/drafts` | Save a sheet as read (`fileName`, `sourceFormat`, `billed`, rows ≤ 20,000, `skippedRows`, `stage`); the sheet's kind. 25 MB. |
| `GET /import/drafts/pending` | Waiting invoices of open imports in the shops in view (All Shops aware) + one summary per import; only the kinds the person may import. |
| `GET /import/drafts/:id` | A saved import (source rows, current rows, answers, discarded, imported); the sheet's kind. Another shop's → 409 naming the shop. |
| `POST /import/drafts/:id/discard-invoices` | `{ keys, discard }` set aside / restore; the sheet's kind. |
| `DELETE /import/drafts/:id` | Discard the whole import (status `discarded`; imported purchases stay); the sheet's kind. |

Import accepts format/provenance, categoryMap, optional markPaid, billed flag and
updateDistributors. It groups supplier/invoice/date rows, matches the supplier by the person's
choice (a supplier id), then GSTIN, then normalized name, and validates quantities (1–500 per
line) and required IMEIs. **It never creates a supplier** (owner decision 2026-11-15): an
unmatched one is an invoice error ("Supplier … is not on file — link it to … or add it as a new
distributor"), so commit only records invoices whose supplier is on file. Earlier batches may
still show `distributorsCreated`; new runs leave it at 0 and the commit result no longer has it.
Preview writes no purchases; **commit is per-invoice transactional**, not whole-file atomic.
Suppliers are matched among **the importing shop's own** distributors only (each shop keeps its
own — see [Distributors](distributors.md)), so "Already recorded" means recorded in this shop.

Duplicates in the preview (2026-12-27): `duplicateOf` and `possibleDuplicate` carry the recorded bill
and `differs` (`date`, `total` beyond ₹1, `units`). A possible duplicate is left out of `summary.ready`,
counts as a problem under review, and is imported only when its key is in `invoiceKeys`. The same
bill twice in one sheet (another date, the number written another way, one supplier under two
names) blocks both until one is discarded. A bill also waiting in another open sheet gets a warning.

Preview additions (2026-11-15): per invoice, `distributor.sheetKey` (name + GSTIN, the key
for choices), `lookAlikes` for an unmatched supplier — up to three on file sharing its PAN
(another state's GSTIN), its phone, or a name ≥ 62 % alike (`nameSimilarity` from
shared-utils) — `sheetDetails`, and `differences` where sheet and record disagree, with
`replace` set for fields the person chose. Per item, `missingAttributes` (required,
non-checkbox details absent; brand/IMEI/display flag excluded) — a **warning, not a block**,
summarised once per invoice — and `requiresImei`. `categoryAttributes` gives each sheet
category's detail definitions for display and editing. Commit with `invoiceKeys` saves only
those invoices while planning the whole sheet (cross-invoice checks still apply); with
`batchId` it adds to that run's `PurchaseImportBatch` (counters incremented), so one file is
one import record. Blanks are filled for suppliers involved when `updateDistributors`;
chosen replacements overwrite. A supplier created by one invoice is the match for that
supplier's later invoices on re-check.

**Imports under review (2026-11-15, owner request).** `PurchaseImportDraft`
(migration `20261115120000_add_purchase_import_drafts`) keeps an uploaded sheet from the
moment it is read until every invoice is imported or discarded: `sourceRows` (as read, never
changed), `rows` (identified/edited), `skippedRows`, `decisions` (category map, supplier
choices/overwrites, blank-filling, paid marking), `invoices` (per-invoice snapshot: `identify` /
`ready` / `problems` / `recorded` / `imported` / `discarded`, amount, units), `discardedKeys`,
`imported` (key → purchase) and `batchId` (one `PurchaseImportBatch` per file). `stage` is
`identify` until the first check, then `review`; `status` `open` → `completed` when nothing is
left to decide, or `discarded`. Preview with `draftId` saves rows + decisions + snapshot;
commit with `draftId` reuses the draft's batch, never imports discarded or already-imported
keys (`skipKeys`), and records what was created. Drafts are shop-owned (tenant-scoped by
the Prisma extension); `sourceFormat` adds `purchase_sheet` (the batch still records it as
`mapped_columns`). Reopening costs no upload, parsing or model calls — only the server check.

Models: `Purchase`, `Product`, `ProductAuditTrail`, `PurchasePayment`, `SupplierAdvance`,
`DistributorCategory`, `PurchaseImportBatch`, stored item classifications and
`PurchaseInvoiceSeries`. Decimal money usually arrives as strings.

## Web behavior

- Registered nested routes: `/purchases/new`, `/purchases/import`, `/purchases/:id`.
  New and import open with `purchases.create` or `purchases.create_unbilled`, and offer only what
  the person may record: someone with just the unbilled permission goes straight to that form, and
  a sheet of the other kind is refused as it is read.
- The billed form requires MRP (the API always did; until 2026-12-27 a blank one failed only on the
  last step, with "Validation error").
- The invoice payment dialog accepts more than is owed, says beforehand how much will become an
  advance, and says afterwards where the money went — including when someone else paid the bill
  while it was open.
- List URL filters include supplier, status, dates, source and invoice search. Default
  date window is the current financial year so far (1 April → today, local date; was 30 days
  until 2026-11-15); invoice search removes the implicit window unless dates are set.
  Current/last FY presets and All Shops shop column are available. "Clear filters" sits in the
  page header's actions (top right), shown only when a filter differs from the defaults.
- Detail header editing is a dialog, not a separate edit route. Payment modes are cash,
  credit/debit card, UPI, bank transfer and cheque.
- Import supports Tally registers, mapped workbooks, purchase sheets and unbilled sheets
  through browser parsers. Identity corrections are reusable.
- **Review step = self-contained invoices** (owner request 2026-11-15;
  [ImportInvoiceParts](../../apps/web/src/pages/purchases/ImportInvoiceParts.tsx)). Each card:
  supplier panel (on file / linked by you + Undo; **Find on file** or **Choose another** searches
  every supplier of the shop / "Supplier not on file" — with any look-alikes
  and their reasons to link, and **Add as new distributor**, which opens
  [AddDistributorDialog](../../apps/web/src/components/AddDistributorDialog.tsx) pre-filled from
  the sheet (name, GSTIN, PAN, phone, address, city, state matched to the list or taken from the
  GSTIN, PIN) and runs the form's own checks: a GSTIN/PAN/phone on file blocks, a similar name
  warns. Saving links every invoice of that sheet supplier to the new record and re-checks;
  without `distributors.create` the button is replaced by a note;
  differences with a tick per field; decisions apply to all that supplier's invoices), every
  product with its category's details as chips, missing required ones in amber, per-unit
  IMEIs; **Edit** (category, brand, model, colour, the category's fields, IMEIs for this line,
  display flag — product fields apply to every line of the same sheet item and are saved as
  a classification correction) and **Find details** (web lookup, fills blanks only); invoice
  **Fill missing details from the web** (one lookup per distinct item, on demand) and
  **Import this invoice**. Imported / already-recorded invoices are read-only and their lines
  are locked against later edits. Each Import re-runs the preview. Rows keep the sheet's
  wording as `itemName` to group "same item" lines.
- On the **Identify items** step, invoices with nothing left to do — imported (now or on an
  earlier visit), already recorded, or discarded — are hidden; "Show N done" lists them greyed
  with their status and **View purchase** instead of **Review & import**, and without their
  lines (their units are saved). The match uses the server's invoice key (`importInvoiceKey`,
  now in shared-utils so web and API agree) — 2026-11-15.
- The **Identify items** step draws its item table **50 invoices at a time** ("Show 50 more" /
  "Show all"); stat cards, the blockers beside *Check the invoices* and "Only those needing
  attention" still cover the whole sheet. Rows and invoice headings are memoised and the
  "no category yet" ticks are local to their panel, because redrawing a 600-invoice /
  1,800-line sheet on every tick or keystroke took seconds (2026-11-15).
- **Add new distributors in bulk (2026-11-15).** When suppliers on the sheet are not on file,
  the review shows a banner with **Add new distributors (N)** (needs `distributors.create`). It
  opens [ImportSuppliersDialog](../../apps/web/src/pages/purchases/ImportSuppliersDialog.tsx): one
  editable row per new supplier (name, GSTIN, phone — first mobile found —, address, city, state,
  PIN), filled from the sheet; purchase sheets carry no city, so it is guessed from the address
  (`guessCityFromAddress` in shared-utils) and must be checked. The shop-scoped
  `check-duplicates` runs over the whole list on opening and again before saving: a GSTIN/PAN/phone
  clash blocks the row and offers **Use that supplier**; a look-alike or similar name needs a
  "different supplier" tick (or **Same supplier** to link). Clean, complete rows are pre-ticked;
  select all / individually. Selected rows are created one by one through `POST /distributors`
  (per-row result shown), then every invoice of each added or linked supplier is linked and the
  sheet re-checked once. The single-invoice **Add as new distributor** form also pre-fills the
  guessed city now.
- **Stored answers whose category was switched off (2026-11-15).** A stored machine answer
  pointing at an inactive or deleted category is worked out again against today's categories
  (and the new answer replaces it); a person's stored choice is kept but shows "The category
  chosen earlier has been switched off — choose another". Found when six Oct-25 answers filed
  under "Small Appliances" (switched off 11 Nov by `flatten-small-appliances.ts`, which since
  2026-12-27 also checks purchase-import answers) came back with no category although Hair Dryer and Trimmer
  now exist. Stored low-confidence guesses (≤ 0.75) now also show "Please check" on the Identify
  step, not only fresh ones. In the review's "Choose a category" panel, a line with no product
  type is listed by the sheet's item name, and the category chosen there is applied (it used to
  be listed by bare model number, e.g. "BT2111", and the choice was ignored).
  Tests: integration `item-classifier.test.ts` (C1, model stubbed), `purchase-import.test.ts` P5.
- **HSN cross-check (2026-11-15).** When the sheet has an HSN column, each item's HSN goes to
  the classifier with its name, and the category list shows the categories' own HSN headings.
  Every machine answer, stored ones included, is checked against the first four digits
  (`hsnConflict` in [item-classifier](../../apps/api/src/modules/purchases/item-classifier.ts)):
  it objects when another category family owns that heading, or the chosen category's own
  heading differs. A contradicted answer is re-asked with the HSN, then web-searched with the HSN
  and the doubt; a web-settled answer is stored as `decided_by='web'` and not re-checked. One the
  web cannot settle stays flagged ("Please check" + reason) at confidence 0.5, which stops it
  being re-asked on later imports. A person's choice is never checked. Category HSN codes are
  patchy (e.g. Almirah blank vs Furniture 9403), so filling them in sharpens the check.
- **Opening a saved sheet again does not pay twice (2026-12-06).** Reopening the Apr–Nov 2026
  register from *Under review* sent 90 of its 755 names back to the model, most with a web
  search, though every one had been seen before. Two causes, both fixed:
  1. *Nothing was saved until the very end.* A run wrote every answer in one `remember` call
     after the last web search, and a run with ~60 searches (10–30 s each, three at a time)
     takes minutes — so one cut short by the browser's 5-minute timeout, leaving the page or the
     API restarting lost everything it had paid for, and the next open redid it. The model's
     answers are now saved before the web searches start, and each search's outcome as it lands
     (in a `finally`, because the HSN branch returns early). Of the 61 contradicted answers
     still re-asked, 14 dated from before the HSN check existed and 47 had a second look that
     never finished; one completed open now settles them for good.
  2. *A name nobody could place was never saved* — no category, no new type to propose, nothing
     from the web — so it was asked about anew on every open (29 names). It is now stored with
     no category and not re-asked, **unless the category list has changed since** (any
     category's `updated_at` later than the answer), when a type added in the meantime may be
     what it is. It still gets the free sibling-name default. A failed request is not an answer
     and is never stored this way: only names the model actually replied about are kept.
  *Still re-asked on each open:* a name whose answer is a proposed **new** category (kept only
  once the category is approved, as before) and one whose category was borrowed from a sibling
  (the person's to confirm).
  Tests: integration `item-classifier.test.ts` R1–R7 (model and web search stubbed); R3, R6 and
  R7 fail against the code before this change.
- **The Identify step shows stored answers at once (2026-12-06).** It sends two requests side by
  side: `cacheOnly: true`, which never calls the model or the web and answers from the store,
  and the normal one, which replaces it when it lands. Anything the normal request would still
  ask about is returned as it stands (or unresolved, "Still being identified.") and listed in
  `stillToAsk`. The screen shows a banner while the background request runs and holds **Check
  the invoices** until it lands, so nothing half-worked goes to review; if it fails, what was
  shown stays and the failure is reported. On the Apr–Nov 2026 register the stored-answers
  request took 151 ms for 755 names, with 734 shown with a category at once and 90 left for
  the background. Test: integration R8.
- **Add a category without leaving the import (2026-12-06).** Every category dropdown on the
  import — the Identify rows, the per-invoice item editor and the "Choose a category for these
  product types" panel — is the shared `CategorySelect`, with "+ Add a new category…" for users
  who hold `categories.create`. The new type is selected on that row and offered everywhere
  else at once; a name already on the list (including a synonym) is caught with "Use …". A type
  added while importing an unbilled sheet is marked as bought without a bill. Details in
  [products](products.md). Checked in the browser on Star Electronics: the option opened the
  dialog, "Almirah" offered "Use Furniture › Wardrobe" and choosing it filled the row, and a new
  type was selected on the row and listed in Settings › Category Manager. The test category and
  import were removed afterwards.
- **A category borrowed from a sibling name (2026-12-03).** Stored answers are keyed on the
  whole item name, so "LG LED 32LR573B6LB" is a name never seen before although "…B6LA" was
  settled weeks ago — and with the model unreachable (no key, no credit, a failed request) it
  arrived with no category at all.
  [similar-items](../../apps/api/src/modules/purchases/similar-items.ts) reads each name as
  words (the make and what the thing is; single letters kept, so W/M and A/C survive) and
  codes (anything with a digit), and offers the nearest earlier decision: the same words in
  any order, then most of the words (Dice ≥ 0.75), then the same leading make-and-type pair
  ("ALMIRAH TRIVENI" ≡ "TRIVENI ALMIRAH"), then a shared model-code family (four characters,
  three of them letters). A category since switched off is not offered. It fills a category the
  model had none for, and argues with one the model gave only when the words are identical and
  a person chose it; the brand travels when the name says it or when every word matches ("SAM
  REF-…" is Samsung twice). Nothing is stored: it shows as "Same as a similar item" at
  confidence 0.5, so it stays on the "worth checking" list and becomes a decision only when
  kept. `fromSimilar` counts them in the classify response, and such answers are not sent for a
  paid web lookup. Tests: unit `similar-items.test.ts` (S, T, U, V).
- **Where a new category is filed (2026-12-03).** A proposed category used to be offered as a
  bare top-level name, because the parent the model named was looked up only among top-level
  categories and the web-search path proposed its product type with no parent at all — so
  "Deep Freezer", "Desert Air Cooler" and "Gaming Laptop" each started a family beside
  Refrigerator, Air Cooler and Laptop.
  [category-placement](../../apps/api/src/modules/purchases/category-placement.ts) now resolves
  every proposal against the shop's own tree before anything is proposed, in this order: an
  exact path or leaf name is that category; a category whose name appears as **whole words**
  inside the proposal is too, longest match winning, so "Juicer Mixer Grinder" reuses Mixer
  Grinder and "Dry Iron" reuses Iron while "Ironing Board" does not; otherwise the new name is
  proposed under the deepest existing family that holds it — the longest matching path prefix,
  else the parent the classifier named resolved **at any depth** by path or plain name, else
  top level. A parent that does not exist is dropped rather than invented, and a category is
  never filed under one of the same name. `suggestedCategory.parentName` therefore carries a
  whole path ("Refrigerator", "Small Appliances > Iron"). The web lookup is asked for the
  product's `family` as well as its type, which becomes that parent. Approving a new category
  also saves the items filed under it through `saveCorrections`, so those names cost no tokens
  on the next import. Tests: unit `category-placement.test.ts` (W, X, Y).
  *Not fixed by this:* a proposal the user leaves unapproved is still not stored, since
  `import_item_classifications` has no column for a pending suggestion.
- **The same product under another name (2026-12-06).** Every rule above compares spellings, so
  none of them could see that an "Almirah" is the shop's "Wardrobe" — the name is not repeated
  and neither contains the other. That is how the duplicate was created in the first place.
  Placement now checks `canonicalCategoryName` from
  [category-names.ts](../../packages/shared-utils/src/category-names.ts) before the containment
  rule, and the containment rule puts both sides through it too, so "Steel Almirah" also finds
  Wardrobe. Matching is two-way: whichever of the two names the tenant holds is the one reused.
  The classifier's prompt additionally lists each category's other names ("also called Almirah,
  Cupboard"), so the model reaches for the existing one first. A proposed name it does not know
  is left alone rather than forced, and an acronym keeps its capitals (OTG, not Otg) from an
  explicit list, because shape alone cannot tell initials from a model shouting "DEEP freezer".
  Tests: unit `category-synonyms.test.ts`.
  *Not fixed by this:* only listed synonyms are caught, so an unfamiliar pair still produces a
  duplicate until the word is added to `CATEGORY_ALIASES`.
  The categories already fragmented before this landed were merged as a data cleanup; see
  [products](products.md) for the scripts and what they did.
- **A bill already on file is pointed out in the same way everywhere** (2026-12-27,
  [RecordedInvoice](../../apps/web/src/components/RecordedInvoice.tsx)): what is recorded, by whom and
  when, what happens because of it, and **Review existing invoice**, which opens the recorded bill
  beside the new one with the differences highlighted, without leaving the entry. It changes
  nothing; its products need `purchases.detail`.
  - *New purchase*: checked as the number, date or supplier is typed. A duplicate stops the wizard;
    a possible one is repeated in the final confirmation. If someone else saves the bill meanwhile,
    the person is taken back to the invoice step with it shown.
  - *Scan invoice*: a duplicate cannot be used. *Edit purchase*: the change is refused.
  - *Import review*: a banner counts the invoices already recorded and how many differ; they are
    under **Already recorded**, possible ones under **Possible duplicates** and out of "Import all".
- Review step invoices carry a status-coloured left rail (ready / problems / already recorded)
  through their item card, with a gap after an open invoice; the Identify step heads each
  invoice with a tinted band, receipt icon and boxed invoice number.
- OCR and web lookup depend on configured providers; they do not prove a scanned/imported
  invoice is correct. The API preview and human review remain necessary.
- Brand (billed and unbilled forms) is a type-or-pick dropdown of the item type's makes, and
  the billed form's model search shows only stock of that type and make plus the make's saved
  model numbers ("sold before") — see the catalog in [Products](products.md) (2026-11-13). A
  purchase adds its makes and models to the catalog when saved.

## Mobile behavior and differences

Planned Flutter parity includes invoice list/detail, billed/unbilled entry, authorized
payments/header correction, import review and deletion safeguards. File-selection/scanning
UX and rollout order remain open. No Flutter delivery or offline write/sync capability is
implemented by these sources; reuse API contracts rather than duplicate accounting rules.

## Dependencies and cross-feature effects

- [Distributors](distributors.md) supplies identity, FIFO settlement, advances and clearing;
  purchases automatically maintain supplier category links.
- [Products](products.md) supplies categories/attributes and post-import enrichment.
  [Transfers](transfers.md) directly creates destination purchases outside ordinary create.
- Bank-linked payments/advances use the shared supplier-advance undo engine.
  [Dashboard](dashboard.md) stock value changes when imported unit placeholders change.
- Existing OCR design is described in [OCR plan](../OCR_INVOICE_AND_REGISTER_PLAN.md);
  it is context, not proof of every current workflow.

## Code and source references

- API [routes](../../apps/api/src/modules/purchases/purchases.routes.ts),
  [controller](../../apps/api/src/modules/purchases/purchases.controller.ts),
  [service](../../apps/api/src/modules/purchases/purchases.service.ts),
  [validation](../../apps/api/src/modules/purchases/purchases.validation.ts),
  [import](../../apps/api/src/modules/purchases/purchases.import.ts),
  [item classifier](../../apps/api/src/modules/purchases/item-classifier.ts),
  [sibling names](../../apps/api/src/modules/purchases/similar-items.ts),
  [category placement](../../apps/api/src/modules/purchases/category-placement.ts),
  [category synonyms](../../packages/shared-utils/src/category-names.ts)
  and [their tests](../../apps/api/tests/unit/category-synonyms.test.ts),
  [numbering](../../apps/api/src/modules/purchases/unbilled-series.ts).
- Web [pages](../../apps/web/src/pages/purchases),
  [hook](../../apps/web/src/hooks/usePurchases.ts),
  [import parsers](../../apps/web/src/lib/purchase-import.ts),
  [Tally adapter](../../apps/web/src/lib/tally-import.ts),
  [routes](../../apps/web/src/App.tsx).
- [Schema](../../apps/api/prisma/schema.prisma),
  [advance engine](../../apps/api/src/modules/distributors/supplier-advances.ts),
  [context](../CONTEXT.md).

## Verification and acceptance

2026-12-27 (duplicate invoices): [duplicate-invoices.test.ts](../../apps/api/tests/integration/duplicate-invoices.test.ts),
18 tests through the HTTP app: overlapping sheets (A), what counts as the same (B), typed in versus
imported, four saves at once and renumbering (C), possible duplicates (D), repeats inside a sheet (E),
goods without a bill (F). 16 of them fail on the code before. In a browser with made-up data in a
separate database: two overlapping sheets, typing a recorded number, another year, someone saving
first, renumbering, and a scan (the scanner's reply was faked; no API key). The main tenant's open
sheet, checked read-only, gives the same 349 recorded / 89 with problems / 4 ready, with no difference
from what is on file and no false duplicate.

2026-12-27 (access, totals, payment dialog, supplier search): new integration file
[purchases-access.test.ts](../../apps/api/tests/integration/purchases-access.test.ts) goes through
the HTTP app — S1–S5 shop view and All Shops, H1 unit history, T1–T2 goods value, R1 required
details, U1–U2 billed/unbilled sheets; each failed before its fix. In a browser, with made-up data
in a separate database: an unbilled-only person recorded a purchase and saw no history panel; a
billed purchase was saved, overpaid, and its total edit refused; a unit's new specification fields
were filled, changed and shown in its history; an import was linked to a supplier found by search
and imported; a bill paid meanwhile turned the whole payment into an advance.
Not tried: invoice scanning and web lookup (need an API key).

2026-12-06 (category synonyms): `npx vitest run tests/unit` — 24 files, 304 tests passed,
including the new `category-synonyms.test.ts` and the existing `category-placement.test.ts`.
`npx tsc --noEmit` in apps/api: 0 errors; `npm run build --workspace=apps/web` passed. Against
the development database, `check-category-synonyms.ts` reused all 22 probe spellings (Almirah,
Fridge, Mixie, Silai Machine, Chest Freezer, TWS …) onto existing categories and still proposed
Pressure Cooker, OTG and Air Fryer as new. The classifier itself was not re-run against a sheet
in this pass, so the prompt's "also called" line is verified by inspection only.

Earlier: source inspection only; no test/build/runtime commands executed. Existing unit tests include
[purchase sheets](../../apps/api/tests/unit/purchase-sheet.test.ts),
[Tally register](../../apps/api/tests/unit/tally-purchase-register.test.ts),
[unbilled sheets](../../apps/api/tests/unit/unbilled-sheet.test.ts) and
[unbilled types](../../apps/api/tests/unit/unbilled-types.test.ts).
Acceptance: tax/header arithmetic; serial/required-IMEI errors; duplicate rerun; mixed
successful/failed imports; unbilled numbering rollback/concurrency; advance consumption;
settled bills; denied pending amounts; by-ID scope; deletion guards and All Shops writes.

## Known gaps and next work

- Server-side redaction of pending amounts is missing: `purchases.view_pending_amount` hides only
  the web column. The supplier selector initially fetches a bounded list.
- Tax is not checked against the units' GST rates; only the goods value is.
- The billed form's review step lists one row for a product entered by quantity, though the
  heading and totals count every unit.
- The "New distributor" buttons on the purchase forms show without `distributors.create`; the
  server refuses the save.
- Some manual versus imported pricing markers differ. Do not describe every stock entry
  path as identical. Flutter is not implemented.
- Import review: each edit, supplier decision and per-invoice import re-runs the whole-sheet preview (~1 s for 1,800
  lines). Web lookups are not cached server-side — repeating one costs another search.

## Decisions and review checkpoint

2026-12-27 (owner): an invoice already entered is never updated by a later sheet or entry; the person
is told and can review the recorded one. Chosen by the purchases chat: the same number in another
financial year is a warning, not a refusal (before, it was refused outright).

2026-12-27 (owner asked for every reported gap to be fixed; details chosen by the purchases chat):
a goods value off by more than rounding is **refused**, not warned about; an unbilled sheet needs
the unbilled permission even for someone who may record billed purchases; overpaying one invoice is
allowed in the dialog, with the advance stated before saving.

2026-11-15 (owner): two bugs found importing into Vinod Electronics. (1) Invoice 00001 was
saved into VHA: the header shop is per-tab memory but requests read the shop from storage shared
by all tabs, so another tab's switch silently redirected this one. Fixed in `Header.tsx` (tabs
follow a switch made elsewhere, with a notice and a data reset); a saved import is still refused
in another shop (409). The misfiled purchase was deleted via the app (1 unit, no payments).
(2) Suppliers showed in every shop: suppliers are now **per shop** (see
[Distributors](distributors.md)); the import matches only the importing shop's suppliers.
Verified: full API suite (30 files), typecheck 5/5, browser two-tab check on Star.

2026-11-15 (owner): **no silent supplier creation** — an invoice from a supplier not on file
cannot be imported until the person links it to one on file or adds it through the
distributor form (with the same duplicate checks as adding one by hand); a single imported
invoice stays on the page with a confirmation and links to Purchases / the next invoice.
Verified: `purchase-import.test.ts` P1/P1b (refused while not on file, imported once added) and
Q2, `distributors.test.ts` I6 (import no longer creates the supplier); full API suite 408/408;
`npx turbo typecheck` 5/5; browser check on Star (saved import with an unknown supplier → form
pre-filled incl. state from "UTTAR PRADESH" and PAN from GSTIN → saved → Ready → imported →
confirmation → Open in Purchases showed the April invoice; a second sheet supplier with the same
phone was offered as a look-alike and the form refused its phone). Test data removed.

2026-11-15 (owner): the import review is per invoice — own Import button plus the global one,
one import record per file; supplier look-alikes and sheet-vs-record differences are decided
by the person (update or keep, per field); missing required details **warn** and the units
show on the product list as needing them (IMEIs still block); web detail lookup is **on
demand** (per product / per invoice). Verified: integration `purchase-import.test.ts`
(P1–P4: look-alikes and choices, differences and chosen replacement, two per-invoice commits
into one batch, missing-detail warnings vs IMEI errors); full API suite 386/386; browser
check on the Star tenant with the Apr–Oct workbook and a stubbed classify call (two test
suppliers and one imported invoice, all removed afterwards).

2026-11-15: item identification uses the supplier's HSN. Cause found: the prompt's own
abbreviation table said "HT = home theatre", so `HAIER HFC-500 DPW5 HT DF` (HSN 84183010) was
stored as Home Theatre at 0.90 confidence and never web-searched (search ran only for unplaced
names). A dry run over the main tenant's 686 stored answers for the Apr–Oct 2026 sheet found 68
HSN contradictions — real misreadings (Havells purifiers as Hair Dryer, inverters as Inverter
Battery, a wall fan as Furniture, tablets as Smartphone…) mixed with category-HSN gaps and
supplier HSN typos — hence "re-ask, then web search, then flag" rather than flagging outright.
Verified: re-classifying the HAIER line returned Refrigerator › Deep Freezer; unit tests
`item-classifier-hsn.test.ts`.

2026-11-15: Identify-items step made responsive on large sheets (paged table, memoised rows,
panel-local ticks). Measured in a dev browser on the 621-invoice Apr–Oct 2026 workbook (Star
tenant, classify response stubbed): a tick went from 0.7–1.1 s to ~16 ms, a brand keystroke to
~15–20 ms. Server import contract unchanged.

2026-11-10: current four-step billed wizard supersedes older five-step context summaries;
number series are tenant/category-scoped; imports are per-invoice transactions. Flutter is
approved for eventual authorized web parity using the shared API. No checkpoint edits made.
