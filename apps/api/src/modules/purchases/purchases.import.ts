import { Prisma } from '@prisma/client';
import type {
  ComparedInvoice,
  DistributorOverwriteField,
  ImportAttributeDefinition,
  ImportDraftInvoice,
  PurchaseImportPreview,
  PurchaseImportPreviewInvoice,
  PurchaseImportRequest,
  PurchaseImportResult,
  PurchaseImportRow,
  RecordedInvoice,
  SupplierLookAlike,
} from '@retailerp/shared-types';
import { describeGstin, formatDateIN, getFinancialYearForDate, invoiceNumberKey, importInvoiceKey as sharedImportInvoiceKey, nameSimilarity, normalizePhone, normalizeTaxId, provablyDifferentBusinesses, SIMILAR_NAME_THRESHOLD, supplierNameKey } from '@retailerp/shared-utils';
import { prisma } from '../../config/database.js';
import { applySupplierAdvances, lockSuppliers, supplierTransaction } from '../distributors/supplier-advances.js';
import { checkInvoices, DuplicateInvoiceError } from './purchases.duplicates.js';

/**
 * Bulk import of purchases from a spreadsheet (a Tally purchase register,
 * or any sheet mapped to the same fields in the browser).
 *
 * `preview` and `commit` share one planning step, so what the person
 * reviewed is exactly what gets saved. Each invoice is saved in its own
 * transaction: one bad invoice never blocks the rest, and re-running an
 * import skips invoices already recorded for that supplier.
 */

/**
 * The attribute that holds a handset’s IMEI numbers. Where a category
 * requires it, a line without IMEIs is an error rather than a warning: an
 * untraceable phone is no use for warranty or for finding who bought it.
 */
const IMEI_ATTRIBUTE = 'imeiNumbers';

const round2 = (n: number) => Math.round(n * 100) / 100;
const clean = (s: string | undefined | null) => (s ?? '').replace(/\s+/g, ' ').trim();
const lower = (s: string | undefined | null) => clean(s).toLowerCase();

/** Supplier name for matching: lower-case, no punctuation or "M/s". */
const nameKey = supplierNameKey;

/** The invoice a row belongs to: supplier, invoice number and date. */
export const importInvoiceKey = (row: Pick<PurchaseImportRow, 'distributorName' | 'invoiceNumber' | 'invoiceDate'>): string =>
  sharedImportInvoiceKey(row);

function normalizeGst(gst: string | undefined): string | null {
  const g = clean(gst).toUpperCase().replace(/\s+/g, '');
  return /^[0-9]{2}[A-Z0-9]{13}$/.test(g) ? g : null;
}

/** The sheet's PAN, or — when that column is empty — the one inside the supplier's GSTIN. */
const sheetPan = (row: PurchaseImportRow | undefined) =>
  clean(row?.distributorPan).toUpperCase().slice(0, 10) || describeGstin(row?.distributorGst)?.pan || '';

/**
 * Supplier details a sheet can fill in on a supplier already on file.
 *
 * Only blanks are ever filled: a Tally register is a snapshot of what the
 * shop's accountant typed, so it is good enough to complete a record but not
 * to overrule one somebody maintains by hand.
 */
const FILLABLE_FIELDS = [
  { field: 'gstNumber', label: 'GSTIN', from: (row: PurchaseImportRow) => normalizeGst(row.distributorGst) ?? '' },
  { field: 'panNumber', label: 'PAN', from: sheetPan },
  { field: 'phone', label: 'Phone', from: (row: PurchaseImportRow) => clean(row.distributorPhone).replace(/\D/g, '').slice(-10) },
  { field: 'addressLine1', label: 'Address', from: (row: PurchaseImportRow) => clean(row.distributorAddress).slice(0, 255) },
  { field: 'city', label: 'City', from: (row: PurchaseImportRow) => clean(row.distributorCity).slice(0, 100) },
  { field: 'state', label: 'State', from: (row: PurchaseImportRow) => clean(row.distributorState).slice(0, 100) },
  { field: 'pincode', label: 'PIN code', from: (row: PurchaseImportRow) => clean(row.distributorPincode).replace(/\D/g, '').slice(0, 6) },
] as const;

interface PlanContext {
  tenantId: string;
  shopId: string;
  /** Invoices of the saved sheet that are out of it: set aside, or imported before. */
  skipKeys?: ReadonlySet<string>;
}

interface CategoryWithAttributes {
  attributes: Array<{
    attributeName: string;
    attributeLabel: string;
    attributeType: string;
    isRequired: boolean;
    options: Prisma.JsonValue;
  }>;
}

/**
 * Attributes the import screen shows elsewhere, not among a product's details:
 * the brand has its own column, IMEIs are per unit, the display flag is a tick.
 */
const NOT_A_DETAIL = new Set(['brand', IMEI_ATTRIBUTE, 'isDemoUnit']);

const requiresImei = (category: CategoryWithAttributes) =>
  category.attributes.some((a) => a.attributeName === IMEI_ATTRIBUTE && a.isRequired);

function attributeDefinitions(category: CategoryWithAttributes): ImportAttributeDefinition[] {
  return category.attributes
    .filter((a) => !NOT_A_DETAIL.has(a.attributeName))
    .map((a) => ({
      name: a.attributeName,
      label: a.attributeLabel,
      type: String(a.attributeType),
      required: a.isRequired,
      options: Array.isArray(a.options) ? (a.options as unknown[]).map(String) : [],
    }));
}

/** A supplier detail reduced for comparison, so "B-62, Sec 57" equals "b 62 sec-57". */
function comparable(field: string, value: string | null | undefined): string {
  if (field === 'phone') return normalizePhone(value);
  if (field === 'gstNumber' || field === 'panNumber' || field === 'pincode') return normalizeTaxId(value);
  return lower(value).replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The PAN inside a GSTIN (characters 3–12): the same business across states. */
const panOf = (gst: string | null | undefined) => {
  const g = normalizeTaxId(gst);
  return g.length === 15 ? g.slice(2, 12) : '';
};

type DistributorRow = {
  id: string; companyName: string; gstNumber: string | null; panNumber: string | null; phone: string | null;
  addressLine1: string | null; city: string | null; state: string | null; pincode: string | null;
};

/**
 * Suppliers on file that might be the sheet's, when nothing matched outright.
 *
 * A supplier billing from another state has a different GSTIN but the same
 * PAN; a renamed or mistyped one keeps its phone; a spelling slip keeps most
 * of the name. Any of those is enough to ask rather than silently create a
 * second record. The person decides.
 */
function findLookAlikes(
  sheet: { name: string; gst: string | null; pan: string; phone: string },
  distributors: DistributorRow[],
): SupplierLookAlike[] {
  const pan = normalizeTaxId(sheet.pan) || panOf(sheet.gst);
  const phone = normalizePhone(sheet.phone);
  const out: SupplierLookAlike[] = [];
  for (const d of distributors) {
    const reasons: string[] = [];
    const theirPan = normalizeTaxId(d.panNumber) || panOf(d.gstNumber);
    if (pan && theirPan === pan) reasons.push("same PAN (a GSTIN of another state or registration)");
    if (phone && normalizePhone(d.phone) === phone) reasons.push('same phone');
    const score = nameSimilarity(sheet.name, d.companyName);
    // A shared word is not a match between two differently registered
    // businesses ("BRS ELECTRONICS" vs "BHARDWAJ ELECTRONICS").
    const registeredApart = provablyDifferentBusinesses({ gstNumber: sheet.gst, panNumber: sheet.pan }, d);
    if (score >= SIMILAR_NAME_THRESHOLD && !registeredApart) reasons.push(`similar name (${Math.round(score * 100)}% alike)`);
    if (reasons.length === 0) continue;
    out.push({ id: d.id, name: d.companyName, gstNumber: d.gstNumber, phone: d.phone, city: d.city, score, reasons });
  }
  // A shared PAN or phone outranks a merely similar name.
  const weight = (l: SupplierLookAlike) => (l.reasons.length - (l.reasons.some((r) => r.startsWith('similar')) ? 1 : 0)) * 2 + l.score;
  return out.sort((a, b) => weight(b) - weight(a)).slice(0, 3);
}

/** A recorded bill beside what the sheet says of it. */
const compareWithSheet = <T extends RecordedInvoice>(recorded: T, sheet: PurchaseImportPreviewInvoice): T & ComparedInvoice => {
  const differs: ComparedInvoice['differs'] = [];
  if (recorded.invoiceDate !== sheet.invoiceDate) differs.push('date');
  // A rupee apart is rounding.
  if (Math.abs(recorded.netAmount - sheet.netAmount) > 1) differs.push('total');
  if (recorded.unitCount !== sheet.unitCount) differs.push('units');
  return { ...recorded, differs };
};

async function plan(request: PurchaseImportRequest, ctx: PlanContext) {
  const rows = request.rows;
  const categoryMap = new Map(
    Object.entries(request.categoryMap ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );

  // --- Lookups ---------------------------------------------------------------
  const [shop, categories, distributors] = await Promise.all([
    prisma.shop.findFirst({ where: { id: ctx.shopId, tenantId: ctx.tenantId }, select: { id: true, name: true, code: true } }),
    prisma.productCategory.findMany({
      where: { tenantId: ctx.tenantId, isActive: true },
      select: {
        id: true,
        name: true,
        path: true,
        isLeaf: true,
        // Every active attribute: which details a product of this type has,
        // which are required, and whether it insists on an IMEI.
        attributes: {
          where: { isActive: true },
          select: { attributeName: true, attributeLabel: true, attributeType: true, isRequired: true, options: true },
          orderBy: { displayOrder: 'asc' },
        },
      },
    }),
    prisma.distributor.findMany({
      // Only this shop's suppliers: another shop's record of the same business is not this shop's.
      where: { tenantId: ctx.tenantId, shopId: ctx.shopId },
      select: {
        id: true, companyName: true, gstNumber: true, panNumber: true, phone: true,
        addressLine1: true, city: true, state: true, pincode: true,
      },
    }),
  ]);
  if (!shop) throw new Error('Shop not found');

  // Category by name; a leaf wins over a parent of the same name.
  const categoryByName = new Map<string, (typeof categories)[number]>();
  for (const c of [...categories].sort((a, b) => Number(a.isLeaf) - Number(b.isLeaf))) {
    categoryByName.set(lower(c.name), c);
  }
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  /**
   * What the "choose a category" panel calls a row: the sheet's product type,
   * else the item as the sheet words it ("HAVELLS BEARD TRIMMER BT2111 BLACK",
   * not the bare model). A choice made there is keyed by the same label.
   */
  const unplacedLabel = (row: PurchaseImportRow) => clean(row.categoryName) || clean(row.itemName) || clean(row.modelNumber);
  /** A category settled by the item classifier wins over matching by name. */
  const resolveCategory = (row: PurchaseImportRow) => {
    if (row.categoryId && categoryById.has(row.categoryId)) return categoryById.get(row.categoryId)!;
    const key = lower(row.categoryName);
    const mappedId = categoryMap.get(lower(unplacedLabel(row)));
    if (mappedId && categoryById.has(mappedId)) return categoryById.get(mappedId)!;
    return key ? categoryByName.get(key) ?? null : null;
  };

  const distributorByGst = new Map(
    distributors.filter((d) => d.gstNumber).map((d) => [d.gstNumber!.toUpperCase(), d]),
  );
  const distributorByName = new Map(distributors.map((d) => [nameKey(d.companyName), d]));
  const distributorById = new Map(distributors.map((d) => [d.id, d]));
  const lookAlikesBySheetKey = new Map<string, SupplierLookAlike[]>();
  /** Attribute definitions of the categories this sheet's products fall in. */
  const categoryAttributes: Record<string, ImportAttributeDefinition[]> = {};

  // --- Group lines into invoices ----------------------------------------------
  const groups = new Map<string, PurchaseImportRow[]>();
  for (const row of rows) {
    const key = importInvoiceKey(row);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const unknownCategoryRows = new Map<string, { name: string; rows: number }>();
  const invoices: PurchaseImportPreviewInvoice[] = [];

  for (const [key, lines] of groups) {
    const first = lines[0];
    const errors: string[] = [];
    const warnings: string[] = [];
    const invoiceNumber = clean(first.invoiceNumber);
    const invoiceDate = clean(first.invoiceDate);
    const distributorName = clean(first.distributorName);

    if (!invoiceNumber) errors.push('Invoice number is missing.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate) || Number.isNaN(Date.parse(invoiceDate))) {
      errors.push(`Invoice date "${first.invoiceDate || '(blank)'}" is not a valid date.`);
    }
    if (!distributorName) errors.push('Supplier name is missing.');

    // Supplier: the person's choice first, then GST number, then name.
    const gst = normalizeGst(lines.find((l) => l.distributorGst)?.distributorGst);
    const sheetKey = `${nameKey(distributorName)}|${gst ?? ''}`;
    const choice = request.distributorChoices?.[sheetKey];
    let matched: (typeof distributors)[number] | undefined;
    let matchedBy: 'gst' | 'name' | 'user' | null = null;
    if (choice && distributorById.has(choice)) {
      matched = distributorById.get(choice);
      matchedBy = 'user';
    } else if (gst && distributorByGst.has(gst)) {
      matched = distributorByGst.get(gst);
      matchedBy = 'gst';
    } else if (distributorName && distributorByName.has(nameKey(distributorName))) {
      matched = distributorByName.get(nameKey(distributorName));
      matchedBy = 'name';
    }
    const sheetValue = (field: string) => FILLABLE_FIELDS.find((f) => f.field === field)!;
    const fromSheet = (field: string) => lines.map(sheetValue(field).from).find(Boolean) ?? '';
    const sheetDetails = {
      panNumber: fromSheet('panNumber'),
      phone: fromSheet('phone'),
      address: fromSheet('addressLine1'),
      city: fromSheet('city'),
      state: fromSheet('state'),
      pincode: fromSheet('pincode'),
    };
    let lookAlikes: SupplierLookAlike[] = [];
    if (!matched && distributorName) {
      if (!lookAlikesBySheetKey.has(sheetKey)) {
        lookAlikesBySheetKey.set(
          sheetKey,
          findLookAlikes({ name: distributorName, gst, pan: sheetDetails.panNumber, phone: sheetDetails.phone }, distributors),
        );
      }
      lookAlikes = lookAlikesBySheetKey.get(sheetKey)!;
      // A supplier is never created behind the person's back: they add it
      // through the distributor form (with its duplicate checks) or link
      // the invoice to one on file.
      errors.push(
        lookAlikes.length > 0
          ? `Supplier "${distributorName}" is not on file — link it to ${lookAlikes.map((l) => `"${l.name}"`).join(' or ')}, or add it as a new distributor.`
          : `Supplier "${distributorName}" is not on file — link it to one that is, or add it as a new distributor.`,
      );
    }
    if (lines.some((l) => clean(l.distributorGst)) && !gst) {
      warnings.push(`GST number "${clean(lines.find((l) => l.distributorGst)?.distributorGst)}" doesn't look valid; it will be left blank.`);
    }

    // Details the sheet can add to a supplier already on file, and where the
    // sheet and the record disagree — the person decides which stands.
    const fieldsToFill: PurchaseImportPreviewInvoice['distributor']['fieldsToFill'] = [];
    const differences: PurchaseImportPreviewInvoice['distributor']['differences'] = [];
    if (matched) {
      const replacing = new Set(request.distributorOverwrites?.[matched.id] ?? []);
      for (const { field, label, from } of FILLABLE_FIELDS) {
        const onFile = clean((matched as Record<string, unknown>)[field] as string | null | undefined);
        const value = lines.map(from).find(Boolean);
        if (!value) continue;
        if (!onFile) {
          if (request.updateDistributors) fieldsToFill.push({ field, label, value });
        } else if (comparable(field, onFile) !== comparable(field, value)) {
          differences.push({
            field: field as DistributorOverwriteField,
            label,
            sheet: value,
            onFile,
            replace: replacing.has(field as DistributorOverwriteField),
          });
        }
      }
    }

    // Lines → items
    const items: PurchaseImportPreviewInvoice['items'] = [];
    const missingDetails = new Set<string>();
    let linesMissingDetails = 0;
    for (const line of lines) {
      const at = `Row ${line.rowNumber}`;
      const modelNumber = clean(line.modelNumber);
      const quantity = Number(line.quantity);
      const amount = line.amount != null ? Number(line.amount) : undefined;
      let rate = line.rate != null ? Number(line.rate) : undefined;
      if ((rate == null || Number.isNaN(rate)) && amount != null && quantity > 0) rate = round2(amount / quantity);

      if (!modelNumber) errors.push(`${at}: item name is missing.`);
      if (!Number.isInteger(quantity) || quantity < 1) {
        errors.push(`${at}: quantity "${line.quantity}" must be a whole number of 1 or more.`);
      } else if (quantity > 500) {
        errors.push(`${at}: quantity ${quantity} is too large for one line.`);
      }
      if (rate == null || Number.isNaN(rate) || rate <= 0) errors.push(`${at}: rate or amount is missing.`);
      if (rate != null && amount != null && quantity > 0 && Math.abs(rate * quantity - amount) > 1) {
        warnings.push(`${at}: quantity × rate (₹${round2(rate * quantity)}) differs from the amount (₹${round2(amount)}).`);
      }
      if (line.serialNumber && quantity > 1) {
        errors.push(`${at}: a serial number can only be given for a single unit (quantity is ${quantity}).`);
      }

      const category = resolveCategory(line);
      const categoryName = clean(line.categoryName);
      if (!category) {
        const label = unplacedLabel(line);
        const k = lower(label);
        const entry = unknownCategoryRows.get(k) ?? { name: label, rows: 0 };
        entry.rows += 1;
        unknownCategoryRows.set(k, entry);
        errors.push(
          categoryName
            ? `${at}: product type "${categoryName}" isn't a known category — choose one.`
            : `${at}: "${label}" has no product type — choose a category for it.`,
        );
      }

      // A phone has to arrive with its IMEI numbers, one set per unit.
      if (category && requiresImei(category)) {
        const supplied = line.unitImeis ?? [];
        const numbered = supplied.filter((unit) => unit.length > 0).length;
        if (numbered === 0) {
          errors.push(`${at}: "${modelNumber}" needs an IMEI number and the sheet gives none.`);
        } else if (numbered !== quantity) {
          errors.push(`${at}: ${numbered} of ${quantity} units have an IMEI number; every one needs its own.`);
        }
      }

      // The first word of an item name is the brand often enough to be
      // tempting and wrong often enough to matter — "KING" is not the maker
      // of "KING STORAGE 6X6". Every unit is stored under its make, so it is
      // asked for rather than guessed.
      const brand = clean(line.brand);
      if (!brand) {
        errors.push(`${at}: "${modelNumber}" has no brand — say which make it is.`);
      }
      const r = rate != null && !Number.isNaN(rate) ? round2(rate) : 0;
      const mrp = line.mrp != null && Number(line.mrp) > 0 ? round2(Number(line.mrp)) : r;

      // Required details the sheet and lookups have not supplied. Sheets
      // rarely carry a TV's screen size, so this warns rather than blocks:
      // the units arrive and the product list shows what is left to fill.
      const attributes = line.attributes ?? {};
      const missingAttributes: Array<{ name: string; label: string }> = [];
      if (category) {
        const definitions = (categoryAttributes[category.id] ??= attributeDefinitions(category));
        for (const definition of definitions) {
          if (!definition.required || definition.type === 'checkbox') continue;
          if (!String(attributes[definition.name] ?? '').trim()) {
            missingAttributes.push({ name: definition.name, label: definition.label });
          }
        }
        if (missingAttributes.length > 0) {
          for (const m of missingAttributes) missingDetails.add(m.label);
          linesMissingDetails += 1;
        }
      }

      items.push({
        rowNumber: line.rowNumber,
        categoryName,
        categoryId: category?.id ?? null,
        categoryLabel: category?.name ?? null,
        brand,
        modelNumber,
        serialNumber: clean(line.serialNumber) || null,
        quantity: Number.isInteger(quantity) && quantity > 0 ? quantity : 0,
        rate: r,
        discount: round2(Number(line.discount) || 0),
        gstAmount: round2(Number(line.gstAmount) || 0),
        mrp,
        attributes,
        isDemoUnit: Boolean(line.isDemoUnit),
        unitImeis: line.unitImeis ?? [],
        requiresImei: Boolean(category && requiresImei(category)),
        missingAttributes,
      });
    }

    const totalAmount = round2(items.reduce((s, i) => s + i.rate * i.quantity, 0));
    if (linesMissingDetails > 0) {
      warnings.push(
        `${linesMissingDetails === 1 ? 'A line is' : `${linesMissingDetails} lines are`} missing ${[...missingDetails].join(', ')} — the units will show as needing details until filled in.`,
      );
    }
    const discountAmount = round2(items.reduce((s, i) => s + i.discount, 0));
    const gstAmount = round2(items.reduce((s, i) => s + i.gstAmount, 0));
    // Rounding the supplier applied, so the stored total is the printed
    // one to the paisa rather than a few paise off it.
    const roundOff = round2(Number(lines.find((l) => l.roundOff != null)?.roundOff) || 0);
    const computedNet = round2(totalAmount - discountAmount + gstAmount + roundOff);
    const printedTotal = lines.find((l) => l.invoiceTotal != null && Number(l.invoiceTotal) > 0)?.invoiceTotal;

    /**
     * What the shop owes is what the bill says, not what its lines add up to.
     *
     * Tax is rounded on each line, so summing them lands a paisa or two from
     * the invoice's own figure — on the October book, 13 of 26 invoices. Where
     * the sheet states a total, that is used and the lines are only checked
     * against it; a difference worth more than a rupee is a real disagreement
     * and is said out loud rather than quietly adopted.
     */
    const netAmount = printedTotal != null ? round2(Number(printedTotal)) : computedNet;
    if (printedTotal != null && Math.abs(Number(printedTotal) - computedNet) > 1) {
      warnings.push(`Lines add up to ₹${computedNet}, but the invoice total in the sheet is ₹${round2(Number(printedTotal))}; the sheet total is used.`);
    }

    invoices.push({
      key,
      invoiceNumber,
      voucherNumber: clean(lines.find((l) => l.voucherNumber)?.voucherNumber) || null,
      invoiceDate,
      rowNumbers: lines.map((l) => l.rowNumber),
      distributor: {
        name: distributorName,
        gstNumber: gst,
        sheetKey,
        matchedId: matched?.id ?? null,
        matchedName: matched?.companyName ?? null,
        matchedBy,
        sheetDetails,
        lookAlikes,
        fieldsToFill,
        differences,
      },
      items,
      unitCount: items.reduce((s, i) => s + i.quantity, 0),
      totalAmount,
      discountAmount,
      gstAmount,
      netAmount,
      duplicateOf: null,
      possibleDuplicate: null,
      errors,
      warnings,
    });
  }

  // --- Already recorded? ---------------------------------------------------
  const checks = await checkInvoices(prisma, [ctx.shopId], invoices.map((inv) => ({
    distributorId: inv.distributor.matchedId,
    invoiceNumber: inv.invoiceNumber,
    invoiceDate: inv.invoiceDate,
    billed: request.billed !== false,
  })));
  for (const [i, inv] of invoices.entries()) {
    const { duplicate, possible } = checks[i];
    if (duplicate) inv.duplicateOf = compareWithSheet(duplicate, inv);
    if (possible) inv.possibleDuplicate = compareWithSheet(possible, inv);
  }

  /** One supplier's number in one financial year, as the check against recorded bills has it. */
  const sameBillKey = (supplier: string, invoiceNumber: string, invoiceDate: string) =>
    [supplier, invoiceNumberKey(invoiceNumber), getFinancialYearForDate(invoiceDate) ?? ''].join('|');

  // The same bill twice in this file: another date, the number written another way, or the
  // supplier under two names. Import neither until one is set aside.
  const byInvoice = new Map<string, PurchaseImportPreviewInvoice[]>();
  for (const inv of invoices) {
    if (!inv.invoiceNumber || ctx.skipKeys?.has(inv.key)) continue;
    const k = sameBillKey(inv.distributor.matchedId ?? nameKey(inv.distributor.name), inv.invoiceNumber, inv.invoiceDate);
    byInvoice.set(k, [...(byInvoice.get(k) ?? []), inv]);
  }
  for (const list of byInvoice.values()) {
    if (list.length < 2) continue;
    for (const inv of list) {
      const others = list.filter((other) => other !== inv).map((other) =>
        `${other.invoiceNumber} dated ${formatDateIN(other.invoiceDate)} (row ${other.rowNumbers[0]})`);
      inv.errors.push(
        `This invoice is in the sheet ${list.length} times for this supplier — also as ${others.join(', ')}. Discard the wrong one, or correct the sheet and upload it again.`,
      );
    }
  }

  // The same bill waiting in another uploaded sheet. Either can be imported; the other is then
  // refused as already recorded.
  const otherSheets = await prisma.purchaseImportDraft.findMany({
    where: {
      tenantId: ctx.tenantId, shopId: ctx.shopId, status: 'open', billed: request.billed !== false,
      ...(request.draftId ? { id: { not: request.draftId } } : {}),
    },
    select: { fileName: true, createdAt: true, invoices: true },
  });
  const waiting = new Map<string, string>();
  for (const sheet of otherSheets) {
    for (const inv of (sheet.invoices ?? []) as unknown as ImportDraftInvoice[]) {
      if (inv.status !== 'identify' && inv.status !== 'ready' && inv.status !== 'problems') continue;
      waiting.set(sameBillKey(nameKey(inv.supplier), inv.invoiceNumber, inv.invoiceDate), `"${sheet.fileName}", uploaded ${formatDateIN(sheet.createdAt)}`);
    }
  }
  for (const inv of invoices) {
    const where = !inv.duplicateOf && waiting.get(sameBillKey(nameKey(inv.distributor.name), inv.invoiceNumber, inv.invoiceDate));
    if (where) inv.warnings.push(`Also waiting for review in ${where}. Import it from one of the two sheets; the other will then show it as already recorded.`);
  }

  invoices.sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.invoiceNumber.localeCompare(b.invoiceNumber));

  const newSuppliers = new Set(
    invoices.filter((i) => !i.distributor.matchedId && i.distributor.name).map((i) => i.distributor.sheetKey),
  );

  // Supplier updates, collected once per supplier rather than per invoice:
  // blanks the sheet fills, and values the person chose to replace.
  const updatesById = new Map<string, PurchaseImportPreview['distributorUpdates'][number]>();
  for (const inv of invoices) {
    const id = inv.distributor.matchedId;
    if (!id) continue;
    const changes = [
      ...inv.distributor.fieldsToFill,
      ...inv.distributor.differences
        .filter((d) => d.replace)
        .map((d) => ({ field: d.field, label: d.label, value: d.sheet, replace: true })),
    ];
    if (changes.length === 0) continue;
    const entry = updatesById.get(id) ?? { distributorId: id, name: inv.distributor.matchedName ?? inv.distributor.name, fields: [] };
    for (const field of changes) {
      if (!entry.fields.some((f) => f.field === field.field)) entry.fields.push(field);
    }
    updatesById.set(id, entry);
  }

  /**
   * Is this sheet even for this shop? A Tally register is exported one
   * entity at a time, so importing September's Vinod Electronics register
   * into Nishant Electronics is the easiest mistake to make here — and the
   * one that takes longest to unpick afterwards.
   */
  const consigneeNames = [...new Set(rows.map((r) => clean(r.consigneeName)).filter(Boolean))];
  const sheetOwnerName = clean(request.sheetOwnerName) || null;
  const shopNameKey = nameKey(shop.name);
  const namesToCheck = consigneeNames.length > 0 ? consigneeNames : sheetOwnerName ? [sheetOwnerName] : [];
  const shopCheck = namesToCheck.length > 0
    ? { sheetOwnerName, consigneeNames, matches: namesToCheck.every((n) => nameKey(n) === shopNameKey) }
    : null;

  const preview: PurchaseImportPreview = {
    shop,
    shopCheck,
    invoices,
    unknownCategories: [...unknownCategoryRows.values()].sort((a, b) => b.rows - a.rows),
    distributorUpdates: [...updatesById.values()],
    categoryAttributes,
    summary: {
      invoices: invoices.length,
      ready: invoices.filter((i) => i.errors.length === 0 && !i.duplicateOf && !i.possibleDuplicate).length,
      units: invoices.reduce((s, i) => s + i.unitCount, 0),
      newDistributors: newSuppliers.size,
      updatedDistributors: updatesById.size,
      duplicates: invoices.filter((i) => i.duplicateOf).length,
      possibleDuplicates: invoices.filter((i) => i.possibleDuplicate).length,
      withErrors: invoices.filter((i) => i.errors.length > 0 && !i.duplicateOf).length,
      demoUnits: invoices.reduce(
        (s, i) => s + i.items.filter((item) => item.isDemoUnit).reduce((n, item) => n + item.quantity, 0),
        0,
      ),
    },
  };
  return { preview, rows };
}

const skippedFor = (recorded: RecordedInvoice) => ({
  status: 'skipped' as const,
  purchaseId: recorded.purchaseId,
  message: new DuplicateInvoiceError(recorded).message,
  duplicateOf: recorded,
});

export const purchaseImportService = {
  async preview(request: PurchaseImportRequest, ctx: PlanContext): Promise<PurchaseImportPreview> {
    return (await plan(request, ctx)).preview;
  },

  async commit(
    request: PurchaseImportRequest,
    ctx: PlanContext & { userId: string },
  ): Promise<PurchaseImportResult> {
    const { preview, rows } = await plan(request, ctx);
    const rowByNumber = new Map(rows.map((r) => [r.rowNumber, r]));
    const results: PurchaseImportResult['results'] = [];
    // Importing invoice by invoice: only these are saved, though the whole
    // sheet was planned (so cross-invoice checks still see every line).
    const wanted = request.invoiceKeys?.length ? new Set(request.invoiceKeys) : null;
    // Invoices the person set aside are never imported, whatever was asked for.
    const chosen = (wanted ? preview.invoices.filter((inv) => wanted.has(inv.key)) : preview.invoices)
      .filter((inv) => !ctx.skipKeys?.has(inv.key));

    // One record per uploaded file, so every invoice it brought in can be
    // traced back to it — and shown as imported on the list. Importing one
    // invoice at a time adds to the same record rather than starting another.
    const existingBatch = request.batchId
      ? await prisma.purchaseImportBatch.findFirst({
          where: { id: request.batchId, tenantId: ctx.tenantId, shopId: ctx.shopId },
          select: { id: true },
        })
      : null;
    const batch = existingBatch ?? await prisma.purchaseImportBatch.create({
      data: {
        tenantId: ctx.tenantId,
        shopId: ctx.shopId,
        fileName: clean(request.fileName).slice(0, 255) || 'spreadsheet',
        sourceFormat: request.sourceFormat === 'tally_purchase_register' ? 'tally_purchase_register' : 'mapped_columns',
        period: clean(request.period).slice(0, 100) || null,
        sheetOwnerName: clean(request.sheetOwnerName).slice(0, 300) || null,
        createdBy: ctx.userId,
      },
      select: { id: true },
    });

    const updatedDistributors = new Set<string>();

    /**
     * Fill in blank supplier details before touching the invoices.
     *
     * This used to sit inside the transaction that records a purchase, so
     * it never ran for an invoice already on file. Re-importing a book to
     * pick up supplier details it had gained — which is exactly when this
     * matters — skipped nearly all of them, and the preview promised
     * updates the import then did not make.
     *
     * Supplier details have nothing to do with whether a particular bill is
     * new, so they are applied once per supplier, for the whole sheet.
     */
    const suppliersInvolved = new Set(chosen.map((inv) => inv.distributor.matchedId).filter(Boolean));
    for (const update of preview.distributorUpdates) {
      if (!suppliersInvolved.has(update.distributorId)) continue;
      try {
        // Read it again here: what gets filled is what is still blank now,
        // not what was blank when the preview was built.
        const current = await prisma.distributor.findFirst({
          where: { id: update.distributorId, tenantId: ctx.tenantId },
          select: {
            gstNumber: true, panNumber: true, phone: true,
            addressLine1: true, city: true, state: true, pincode: true,
          },
        });
        if (!current) continue;
        const data: Record<string, string> = {};
        for (const { field, value, replace } of update.fields) {
          const existing = clean((current as Record<string, unknown>)[field] as string | null | undefined);
          // A blank is filled; a value on file changes only when the person said so.
          if (!existing || replace) data[field] = value;
        }
        if (Object.keys(data).length === 0) continue;
        await prisma.distributor.update({
          where: { id: update.distributorId },
          data: data as Prisma.DistributorUpdateInput,
        });
        updatedDistributors.add(update.distributorId);
      } catch (cause) {
        // A supplier that cannot be topped up must not stop the import.
        console.warn('[purchase-import] could not fill in supplier details:', cause);
      }
    }

    for (const inv of chosen) {
      const base = { key: inv.key, invoiceNumber: inv.invoiceNumber, distributorName: inv.distributor.name };
      if (inv.duplicateOf) {
        results.push({ ...base, ...skippedFor(inv.duplicateOf) });
        continue;
      }
      if (inv.errors.length > 0) {
        results.push({ ...base, status: 'failed', message: inv.errors[0] });
        continue;
      }
      if (inv.possibleDuplicate && !wanted) {
        const other = inv.possibleDuplicate;
        results.push({
          ...base, status: 'failed',
          message: `This may be a bill already on file (${other.invoiceNumber} from ${other.supplier}, ${formatDateIN(other.invoiceDate)}). Compare them, then import it on its own.`,
        });
        continue;
      }

      try {
        const outcome = await supplierTransaction(async (tx) => {
          // Only suppliers on file reach here: an unmatched one is an error in the plan.
          const distributorId = inv.distributor.matchedId!;
          // Asked again once the supplier is ours: another import, or someone typing the bill in,
          // may have recorded it since the sheet was checked.
          await lockSuppliers(tx, [distributorId]);
          const [now] = await checkInvoices(tx, [ctx.shopId], [
            { distributorId, invoiceNumber: inv.invoiceNumber, invoiceDate: inv.invoiceDate, billed: request.billed !== false },
          ]);
          if (now.duplicate) return { skipped: now.duplicate };

          const purchase = await tx.purchase.create({
            data: {
              tenantId: ctx.tenantId,
              shopId: ctx.shopId,
              distributorId,
              invoiceNumber: inv.invoiceNumber,
              invoiceDate: new Date(`${inv.invoiceDate}T00:00:00.000Z`),
              totalAmount: inv.totalAmount,
              gstAmount: inv.gstAmount,
              discountAmount: inv.discountAmount,
              netAmount: inv.netAmount,
              amountPaid: request.markPaid ? inv.netAmount : 0,
              paymentStatus: request.markPaid ? 'paid' : 'pending',
              notes: request.billed === false ? 'Imported from spreadsheet (no bill)' : 'Imported from spreadsheet',
              billed: request.billed !== false,
              source: 'excel_import',
              importBatchId: batch.id,
              createdBy: ctx.userId,
            },
          });

          // One product record per unit, the same as entering it by hand.
          const units: Prisma.ProductCreateManyInput[] = [];
          for (const item of inv.items) {
            const row = rowByNumber.get(item.rowNumber);
            const costPerUnit = round2(item.rate - item.discount / item.quantity);
            const givenSellingPrice = row?.sellingPrice != null && Number(row.sellingPrice) > 0 ? round2(Number(row.sellingPrice)) : null;
            const givenMrp = row?.mrp != null && Number(row.mrp) > 0 ? round2(Number(row.mrp)) : null;
            const attributes: Record<string, unknown> = { importedFrom: 'excel', ...item.attributes };
            if (row?.hsnCode) attributes.hsnCode = clean(row.hsnCode);
            if (row?.gstRate != null) attributes.gstRate = Number(row.gstRate);
            if (item.isDemoUnit) attributes.isDemoUnit = true;
            // A purchase register carries cost and nothing else. Rather than
            // invent a retail price, the unit is stored at cost and marked so
            // it can be found and priced before it is sold.
            if (!givenMrp && !givenSellingPrice) attributes.priceNotSet = true;
            // No real model was established, so the item name is standing in.
            // Marked rather than refused: the unit was genuinely bought.
            if (row?.modelKnown === false) attributes.modelNotSet = true;

            for (let n = 0; n < item.quantity; n += 1) {
              // Each unit keeps its own IMEI numbers, so a handset can be
              // traced from this invoice to the customer who buys it.
              const imeis = item.unitImeis?.[n] ?? [];
              const unitAttributes = imeis.length > 0
                ? { ...attributes, [IMEI_ATTRIBUTE]: imeis }
                : attributes;
              units.push({
                tenantId: ctx.tenantId,
                shopId: ctx.shopId,
                categoryId: item.categoryId!,
                brand: item.brand.slice(0, 200),
                modelNumber: item.modelNumber.slice(0, 200),
                serialNumber: item.serialNumber,
                mrp: givenMrp ?? item.mrp,
                sellingPrice: givenSellingPrice ?? givenMrp ?? item.mrp,
                purchasePrice: costPerUnit > 0 ? costPerUnit : item.rate,
                color: clean(row?.color).slice(0, 50) || null,
                distributorId,
                purchaseId: purchase.id,
                status: 'in_stock',
                dynamicAttributes: unitAttributes as Prisma.InputJsonValue,
                warrantyMonths: row?.warrantyMonths != null ? Math.round(Number(row.warrantyMonths)) : null,
                createdBy: ctx.userId,
              });
            }
          }
          const products = await tx.product.createManyAndReturn({ data: units, select: { id: true } });
          await tx.productAuditTrail.createMany({
            data: products.map((p) => ({
              tenantId: ctx.tenantId,
              productId: p.id,
              eventType: 'purchased',
              toShopId: ctx.shopId,
              referenceId: purchase.id,
              referenceType: 'purchase',
              performedBy: ctx.userId,
              notes: `Imported purchase from ${inv.distributor.name}, Invoice: ${inv.invoiceNumber}`,
            })),
          });

          await tx.distributorCategory.createMany({
            data: [...new Set(inv.items.map((i) => i.categoryId!))].map((categoryId) => ({
              tenantId: ctx.tenantId,
              distributorId: distributorId!,
              categoryId,
            })),
            skipDuplicates: true,
          });

          if (request.markPaid) {
            await tx.purchasePayment.create({
              data: {
                tenantId: ctx.tenantId,
                purchaseId: purchase.id,
                amount: inv.netAmount,
                paymentMode: request.markPaid.paymentMode,
                paymentDate: new Date(`${inv.invoiceDate}T00:00:00.000Z`),
                notes: 'Imported as paid',
                createdBy: ctx.userId,
              },
            });
          } else {
            // Money already paid to this supplier in advance pays this bill first.
            await applySupplierAdvances(tx, ctx.shopId, distributorId!);
          }
          return { created: purchase.id };
        });

        if (outcome.skipped) {
          results.push({ ...base, ...skippedFor(outcome.skipped) });
        } else {
          results.push({ ...base, status: 'created', purchaseId: outcome.created });
        }
      } catch (error) {
        results.push({ ...base, status: 'failed', message: error instanceof Error ? error.message : 'Could not save' });
      }
    }

    const created = results.filter((r) => r.status === 'created');
    const createdKeys = new Set(created.map((r) => r.key));
    const importedInvoices = chosen.filter((i) => createdKeys.has(i.key));

    // Added to, not overwritten: one invoice at a time builds up one record.
    await prisma.purchaseImportBatch.update({
      where: { id: batch.id },
      data: {
        invoiceCount: { increment: created.length },
        unitCount: { increment: importedInvoices.reduce((s, i) => s + i.unitCount, 0) },
        netAmount: { increment: round2(importedInvoices.reduce((s, i) => s + i.netAmount, 0)) },
        skippedCount: { increment: results.filter((r) => r.status === 'skipped').length },
        failedCount: { increment: results.filter((r) => r.status === 'failed').length },
        distributorsUpdated: { increment: updatedDistributors.size },
      },
    });

    return {
      results,
      created: created.length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      failed: results.filter((r) => r.status === 'failed').length,
      distributorsUpdated: updatedDistributors.size,
      batchId: batch.id,
    };
  },

  /** Past import runs, newest first, for the imports history. */
  async listBatches(ctx: { tenantId: string; shopIds: string[] }, limit = 20) {
    const batches = await prisma.purchaseImportBatch.findMany({
      where: { tenantId: ctx.tenantId, shopId: { in: ctx.shopIds } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      include: {
        shop: { select: { id: true, name: true, code: true } },
        creator: { select: { fullName: true } },
      },
    });
    return batches.map((batch) => ({
      id: batch.id,
      fileName: batch.fileName,
      sourceFormat: batch.sourceFormat,
      period: batch.period,
      sheetOwnerName: batch.sheetOwnerName,
      shop: batch.shop,
      invoiceCount: batch.invoiceCount,
      unitCount: batch.unitCount,
      netAmount: Number(batch.netAmount),
      skippedCount: batch.skippedCount,
      failedCount: batch.failedCount,
      distributorsCreated: batch.distributorsCreated,
      distributorsUpdated: batch.distributorsUpdated,
      createdByName: batch.creator?.fullName ?? null,
      createdAt: batch.createdAt.toISOString(),
    }));
  },
};
