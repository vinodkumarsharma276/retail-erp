import type { PossibleDuplicate, RecordedInvoice } from './purchase.types';

/**
 * Bulk purchase import (e.g. a Tally purchase register exported to Excel).
 *
 * The browser reads the sheet and maps its columns to these fields; the
 * server matches suppliers and product types, groups lines into invoices,
 * and reports problems before anything is saved.
 */

/** One line of the sheet, after column mapping. Amounts are in rupees. */
export interface PurchaseImportRow {
  /** Row number in the Excel sheet, for messages ("row 14"). */
  rowNumber: number;
  invoiceNumber: string;
  /** YYYY-MM-DD */
  invoiceDate: string;
  distributorName: string;
  distributorGst?: string;
  distributorPhone?: string;
  distributorAddress?: string;
  distributorCity?: string;
  distributorState?: string;
  distributorPincode?: string;
  distributorPan?: string;
  /** Product type, matched to a category by name. */
  categoryName?: string;
  /**
   * A category settled outright — by the item classifier, or by hand in the
   * preview. Takes precedence over matching `categoryName`.
   */
  categoryId?: string | null;
  brand?: string;
  /** Item / model name. */
  modelNumber: string;
  /**
   * The item exactly as the sheet words it, kept when the classifier replaces
   * `modelNumber` with a cleaned model. Lines with the same wording are the
   * same product, so a detail corrected on one applies to all of them.
   */
  itemName?: string;
  serialNumber?: string;
  quantity: number;
  /** Price per unit before GST. Worked out from `amount` when not given. */
  rate?: number;
  /** Line amount before GST (quantity × rate). */
  amount?: number;
  mrp?: number;
  sellingPrice?: number;
  discount?: number;
  /** Line GST in rupees — CGST + SGST + IGST if the sheet splits them. */
  gstAmount?: number;
  gstRate?: number;
  /**
   * Rounding the supplier applied to the invoice total, debit positive.
   * Indian invoices are rounded to the rupee, so without this the stored
   * total differs from the printed one by a few paise per invoice.
   */
  roundOff?: number;
  /** Invoice total as printed, used only to cross-check. */
  invoiceTotal?: number;
  hsnCode?: string;
  color?: string;
  warrantyMonths?: number;
  /** Category attributes to store on each unit (RAM, storage, size). */
  attributes?: Record<string, string>;
  /**
   * IMEI numbers for each unit of this line, in order: one entry per unit,
   * each holding that handset’s number or numbers. A dual-SIM handset has
   * two, so this is a list of lists rather than a flat list.
   */
  unitImeis?: string[][];
/**
   * False when no real model number could be worked out and the item name
   * is standing in for one. The unit is still imported — it was bought and
   * it exists — but it is marked so the gap can be filled from the product
   * list rather than holding up the whole sheet.
   */
  modelKnown?: boolean;
  /** A display or demo piece: bought, but not sellable as new. */
  isDemoUnit?: boolean;
  /** The buyer named on the voucher, used to check the sheet matches the shop. */
  consigneeName?: string;
  /** Tally's own voucher number, kept alongside the supplier invoice number. */
  voucherNumber?: string;
}

/** How a sheet was read: Tally register, the shop's own purchase sheet, columns mapped by hand, or goods without a bill. */
export type ImportSourceFormat = 'tally_purchase_register' | 'purchase_sheet' | 'mapped_columns' | 'unbilled_sheet';

export interface PurchaseImportRequest {
  rows: PurchaseImportRow[];
  /** Sheet product-type name (lower-cased) → category id. Key `""` = rows with no type. */
  categoryMap?: Record<string, string>;
  /** Record the imported invoices as already paid, with this payment mode. */
  markPaid?: { paymentMode: 'cash' | 'upi' | 'bank_transfer' | 'cheque' } | null;
  /** The file these rows came from, recorded against the import. */
  fileName?: string;
  /**
   * False for goods bought without a bill: no tax, and an invoice number
   * the shop wrote itself rather than one from a supplier.
   */
  billed?: boolean;
  /** How the sheet was read. */
  sourceFormat?: ImportSourceFormat;
  /** Period the register covered, as printed on it ("1-Sep-26 to 30-Sep-26"). */
  period?: string;
  /** The entity named in the sheet header, kept so a mis-filed import can be traced. */
  sheetOwnerName?: string;
  /**
   * Fill blank details (address, state, PIN code, PAN, phone) on suppliers
   * already on file from what the sheet says. Existing values are never
   * overwritten.
   */
  updateDistributors?: boolean;
  /**
   * The person's answer to "which supplier is this?", keyed by the invoice's
   * `distributor.sheetKey`: the id of a supplier on file — one it looks like,
   * or one just added from the review. Absent = matched automatically.
   */
  distributorChoices?: Record<string, string>;
  /**
   * Supplier id → fields whose value on file should be replaced by what the
   * sheet says (a new phone or address). Blanks are filled separately, by
   * `updateDistributors`.
   */
  distributorOverwrites?: Record<string, DistributorOverwriteField[]>;
  /** Import only these invoices (by `key`); the rest of the sheet is still checked. */
  invoiceKeys?: string[];
  /** Add to this import run instead of starting a new one — one run per uploaded file. */
  batchId?: string;
  /**
   * The saved import (see `PurchaseImportDraft`) this belongs to. A check
   * saves its rows and answers; an import records what was brought in.
   */
  draftId?: string;
}

// --- Imports under review ---------------------------------------------------------

/** Where an invoice of a saved import stands. */
export type ImportDraftInvoiceStatus =
  | 'identify' // items on the sheet not yet settled
  | 'ready'
  | 'problems'
  | 'recorded' // already on file before this import
  | 'imported'
  | 'discarded';

/** One invoice of a saved import, as of its last check. */
export interface ImportDraftInvoice {
  key: string;
  invoiceNumber: string;
  invoiceDate: string;
  supplier: string;
  units: number;
  netAmount: number;
  status: ImportDraftInvoiceStatus;
  /** Problems stopping it, when `status` is `problems`. */
  problems: number;
  /** Set once it is on file. */
  purchaseId: string | null;
}

/** The person's answers on the review, saved with the import. */
export interface ImportDraftDecisions {
  categoryMap?: Record<string, string>;
  distributorChoices?: Record<string, string>;
  distributorOverwrites?: Record<string, DistributorOverwriteField[]>;
  updateDistributors?: boolean;
  markPaid?: { paymentMode: 'cash' | 'upi' | 'bank_transfer' | 'cheque' } | null;
}

export interface ImportDraftSummary {
  id: string;
  fileName: string;
  sourceFormat: string;
  stage: 'identify' | 'review';
  status: 'open' | 'completed' | 'discarded';
  shop: { id: string; name: string; code: string } | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  counts: Record<ImportDraftInvoiceStatus, number>;
}

/** A sheet read and kept until every invoice on it is imported or set aside. */
export interface PurchaseImportDraft extends ImportDraftSummary {
  billed: boolean;
  period: string | null;
  sheetOwnerName: string | null;
  /** The rows as read from the sheet, before anything was identified. */
  sourceRows: PurchaseImportRow[];
  /** The rows as they now stand. */
  rows: PurchaseImportRow[];
  skippedRows: number[];
  decisions: ImportDraftDecisions;
  invoices: ImportDraftInvoice[];
  discardedKeys: string[];
  /** Invoice key → what it became. */
  imported: Record<string, { purchaseId: string; invoiceNumber: string; distributorName: string }>;
  batchId: string | null;
}

export interface CreateImportDraftRequest {
  fileName: string;
  sourceFormat: ImportSourceFormat;
  billed: boolean;
  period?: string;
  sheetOwnerName?: string;
  stage?: 'identify' | 'review';
  rows: PurchaseImportRow[];
  skippedRows?: number[];
}

/** An invoice waiting on the "Under review" list, with the import it belongs to. */
export interface PendingImportInvoice extends ImportDraftInvoice {
  draftId: string;
  fileName: string;
  stage: 'identify' | 'review';
  shop: { id: string; name: string; code: string } | null;
  uploadedAt: string;
  uploadedByName: string | null;
}

export type DistributorOverwriteField =
  | 'gstNumber'
  | 'panNumber'
  | 'phone'
  | 'addressLine1'
  | 'city'
  | 'state'
  | 'pincode';

/** A category attribute as the import screen needs it, to show and edit a product's details. */
export interface ImportAttributeDefinition {
  name: string;
  label: string;
  type: string;
  required: boolean;
  options: string[];
}

export interface PurchaseImportPreviewItem {
  rowNumber: number;
  categoryName: string;
  categoryId: string | null;
  categoryLabel: string | null;
  brand: string;
  modelNumber: string;
  serialNumber: string | null;
  quantity: number;
  rate: number;
  discount: number;
  gstAmount: number;
  mrp: number;
  /** Category attributes that will be stored on each unit. */
  attributes: Record<string, string>;
  /** A display or demo piece, flagged so it is not sold as new. */
  isDemoUnit: boolean;
  /** IMEI numbers for each unit of this line, in order. */
  unitImeis: string[][];
  /** Its category insists on an IMEI for every unit. */
  requiresImei: boolean;
  /**
   * Required details of its category the sheet and the lookups have not
   * supplied (a TV's screen size). Not a block: the units are imported and
   * show on the product list as still needing them. IMEIs are checked apart.
   */
  missingAttributes: Array<{ name: string; label: string }>;
}

/** An existing supplier that might be the one this invoice is from. */
export interface SupplierLookAlike {
  id: string;
  name: string;
  gstNumber: string | null;
  phone: string | null;
  city: string | null;
  /** Name similarity, 0 to 1. */
  score: number;
  /** Plain reasons: "same PAN (another state's GSTIN)", "same phone", "similar name". */
  reasons: string[];
}

/** A recorded bill beside the sheet's version of it. */
export interface ComparedInvoice extends RecordedInvoice {
  /** Where the sheet and the recorded bill disagree. */
  differs: Array<'date' | 'total' | 'units'>;
}

export interface PurchaseImportPreviewInvoice {
  /** Stable grouping key: supplier + invoice number + date. */
  key: string;
  invoiceNumber: string;
  /** The shop's own bill/voucher number, printed beside the supplier's. */
  voucherNumber: string | null;
  invoiceDate: string;
  rowNumbers: number[];
  distributor: {
    name: string;
    gstNumber: string | null;
    /**
     * The sheet's supplier, as `distributorChoices` keys it: one key for
     * every invoice the sheet shows from that supplier.
     */
    sheetKey: string;
    matchedId: string | null;
    matchedName: string | null;
    /** `user` = chosen in the preview rather than matched automatically. */
    matchedBy: 'gst' | 'name' | 'user' | null;
    /** What the sheet says about the supplier, shown (and used to pre-fill the form) when it is not on file. */
    sheetDetails: { panNumber: string; phone: string; address: string; city: string; state: string; pincode: string };
    /** Existing suppliers it might really be, when nothing matched outright. */
    lookAlikes: SupplierLookAlike[];
    /** Blank fields on the matched supplier that the sheet can fill in. */
    fieldsToFill: Array<{ field: string; label: string; value: string }>;
    /** Fields where the sheet and the supplier on file disagree. */
    differences: Array<{
      field: DistributorOverwriteField;
      label: string;
      sheet: string;
      onFile: string;
      /** The person chose to replace the value on file with the sheet's. */
      replace: boolean;
    }>;
  };
  items: PurchaseImportPreviewItem[];
  unitCount: number;
  totalAmount: number;
  discountAmount: number;
  gstAmount: number;
  netAmount: number;
  /** Already recorded for this supplier: never imported, and nothing on file is changed by it. */
  duplicateOf: ComparedInvoice | null;
  /** Might be a bill already on file. Imported only when asked for by itself, not with "all". */
  possibleDuplicate: (ComparedInvoice & Pick<PossibleDuplicate, 'why'>) | null;
  /** Problems that stop this invoice from being imported. */
  errors: string[];
  /** Worth a look, but the invoice can still be imported. */
  warnings: string[];
}

export interface PurchaseImportPreview {
  shop: { id: string; name: string; code: string };
  /**
   * Whether the sheet's consignee looks like the shop being imported into.
   * A Tally register is exported per entity, so importing one into the wrong
   * shop is the easiest mistake to make and the hardest to undo.
   */
  shopCheck: {
    sheetOwnerName: string | null;
    consigneeNames: string[];
    matches: boolean;
  } | null;
  invoices: PurchaseImportPreviewInvoice[];
  /** Product types in the sheet that match no category. `""` = blank. */
  unknownCategories: Array<{ name: string; rows: number }>;
  /** Suppliers on file whose details this import would change. */
  distributorUpdates: Array<{
    distributorId: string;
    name: string;
    /** `replace` = overwrite the value on file; otherwise only a blank is filled. */
    fields: Array<{ field: string; label: string; value: string; replace?: boolean }>;
  }>;
  /** Attribute definitions of every category the sheet's products fall in, by category id. */
  categoryAttributes: Record<string, ImportAttributeDefinition[]>;
  summary: {
    invoices: number;
    ready: number;
    units: number;
    /** Suppliers in the sheet not on file — each has to be added (or linked) before its invoices import. */
    newDistributors: number;
    updatedDistributors: number;
    duplicates: number;
    /** Invoices that might be on file already, left out of `ready`. */
    possibleDuplicates: number;
    withErrors: number;
    demoUnits: number;
  };
}

export interface PurchaseImportResult {
  results: Array<{
    key: string;
    invoiceNumber: string;
    distributorName: string;
    status: 'created' | 'skipped' | 'failed';
    purchaseId?: string;
    message?: string;
    /** The bill on file, when this one was skipped because of it. */
    duplicateOf?: RecordedInvoice;
  }>;
  created: number;
  skipped: number;
  failed: number;
  distributorsUpdated: number;
  /** The import run these invoices belong to, for the purchase list. */
  batchId: string | null;
}

/** One past import run, for the imports history. */
export interface PurchaseImportBatchSummary {
  id: string;
  fileName: string;
  sourceFormat: string;
  period: string | null;
  sheetOwnerName: string | null;
  shop: { id: string; name: string; code: string } | null;
  invoiceCount: number;
  unitCount: number;
  netAmount: number;
  skippedCount: number;
  failedCount: number;
  distributorsCreated: number;
  distributorsUpdated: number;
  createdByName: string | null;
  createdAt: string;
}

/**
 * What the reader made of a sheet’s columns.
 *
 * The shops change their export over time, so a sheet is never coerced into
 * the shape the importer expects. What it did not recognise, and what it
 * expected but could not find, are both put in front of the person
 * uploading before anything is read.
 */
export interface SheetColumnReport {
  /** Columns understood, by their heading in the sheet. */
  recognised: Array<{ heading: string; field: string; label: string }>;
  /** Headings that mean nothing to the importer yet, with sample values. */
  unknown: Array<{ heading: string; samples: string[] }>;
  /** Required columns the sheet does not carry, and what each was for. */
  missingRequired: Array<{ label: string; purpose: string }>;
  /** Optional columns absent. Worth knowing, never a problem. */
  missingOptional: string[];
}
