/**
 * What an edit changed on a unit, written into its history.
 *
 * A bought unit's serial and IMEI numbers are what a warranty claim, a theft
 * report or a supplier return turn on, so a correction to one has to say
 * what it was before and who changed it.
 *
 * History is shown to anyone with `products.audit_trail`, which is wider than
 * who may see the cost price or the supplier, so those two are noted as
 * changed without their values.
 */

type Value = string | number | boolean | null | undefined | { toString(): string } | unknown[];

export interface UnitSnapshot {
  categoryId: string;
  brand: string;
  modelNumber: string;
  serialNumber: string | null;
  mrp: Value;
  sellingPrice: Value;
  purchasePrice: Value;
  color: string | null;
  weightKg: Value;
  warrantyMonths: number | null;
  barcode: string | null;
  notes: string | null;
  distributorId: string | null;
  status: string;
  dynamicAttributes: unknown;
}

export interface ChangeContext {
  /** Category id → name, for the old and the new category. */
  categoryNames: Map<string, string>;
  /** The category's own attributes (name → label); others are bookkeeping and are skipped. */
  attributeLabels: Map<string, string>;
}

const NONE = 'none';

/** Shown without values: see the note at the top. */
const VALUES_WITHHELD = new Set(['purchasePrice', 'distributorId', 'notes']);

const LABELS: Array<[keyof UnitSnapshot, string]> = [
  ['categoryId', 'Category'],
  ['brand', 'Brand'],
  ['modelNumber', 'Model'],
  ['serialNumber', 'Serial number'],
  ['color', 'Colour'],
  ['mrp', 'MRP'],
  ['sellingPrice', 'Selling price'],
  ['purchasePrice', 'Purchase price'],
  ['weightKg', 'Weight (kg)'],
  ['warrantyMonths', 'Warranty (months)'],
  ['barcode', 'Barcode'],
  ['status', 'Status'],
  ['distributorId', 'Supplier'],
  ['notes', 'Notes'],
];

const isMoney = (field: keyof UnitSnapshot) =>
  field === 'mrp' || field === 'sellingPrice' || field === 'purchasePrice' || field === 'weightKg';

/** A value as a person would read it; blank, null and an empty list are all "none". */
function shown(value: unknown, money = false): string {
  if (value === null || value === undefined) return NONE;
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item ?? '').trim()).filter(Boolean);
    return items.length ? items.join(', ') : NONE;
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (money) {
    const n = Number(value);
    if (Number.isFinite(n)) return String(Number(n.toFixed(2)));
  }
  const text = String(value).trim();
  return text || NONE;
}

function attributes(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** One line per changed field, e.g. "Serial number: none → SN123". Empty when nothing changed. */
export function describeChanges(before: UnitSnapshot, after: UnitSnapshot, context: ChangeContext): string[] {
  const lines: string[] = [];

  for (const [field, label] of LABELS) {
    let from = shown(before[field], isMoney(field));
    let to = shown(after[field], isMoney(field));
    if (field === 'categoryId') {
      from = context.categoryNames.get(String(before.categoryId)) ?? from;
      to = context.categoryNames.get(String(after.categoryId)) ?? to;
    }
    if (from === to) continue;
    lines.push(VALUES_WITHHELD.has(field) ? `${label} changed` : `${label}: ${from} → ${to}`);
  }

  const was = attributes(before.dynamicAttributes);
  const now = attributes(after.dynamicAttributes);
  for (const [name, label] of context.attributeLabels) {
    const from = shown(was[name]);
    const to = shown(now[name]);
    if (from !== to) lines.push(`${label}: ${from} → ${to}`);
  }

  return lines;
}
