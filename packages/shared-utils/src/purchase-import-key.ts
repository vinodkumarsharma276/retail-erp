/**
 * Which invoice of an imported purchase sheet a row belongs to: supplier,
 * invoice number and date. The server keys saved imports with it, and the
 * screen uses the same key to tell which invoices are already done.
 */

const clean = (s: string | undefined | null) => (s ?? '').replace(/\s+/g, ' ').trim();
const lower = (s: string | undefined | null) => clean(s).toLowerCase();

/** Supplier name for matching: lower-case, no punctuation or "M/s". */
export function supplierNameKey(name: string): string {
  return lower(name)
    .replace(/^m\/?s\.?\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function importInvoiceKey(row: { distributorName: string; invoiceNumber: string; invoiceDate: string }): string {
  return [supplierNameKey(row.distributorName), lower(row.invoiceNumber), clean(row.invoiceDate)].join('|');
}
