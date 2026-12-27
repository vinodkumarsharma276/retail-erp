/**
 * Spotting a supplier the books already have.
 *
 * Two different questions, with two different answers:
 *
 *   - A GSTIN, PAN, phone or bank account that already belongs to somebody is
 *     not a near-miss, it is the same party twice. That is an error, and the
 *     fix is to go and look at the record that already exists. The exception
 *     is one business registered in two states: it has one PAN (and often one
 *     phone and one account) but two GSTINs, and each is billed separately.
 *
 *   - A name that merely *looks* like one already there might be the same
 *     supplier spelled twice, or might be two real businesses on the same
 *     street. Nobody can tell from the string, so it is a warning and the
 *     person decides.
 *
 * Name matching is done on trigrams rather than by asking a model. It is
 * deterministic, needs no key and no network, runs over a few thousand
 * suppliers in milliseconds, and catches what actually goes wrong in these
 * books — "JAGDAMBE ELECTRONICS" against "JAGDEMBE ELECTRICALS", a missing
 * PVT, a stray full stop.
 */

import { describeGstin } from './gstin';

/** Lower-case, no punctuation, no company-form noise, single spaces. */
export function normalizeCompanyName(name: string): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(
      /\b(m\/?s|private|pvt|limited|ltd|llp|co|company|and|the|india|enterprises?|traders?|trading)\b/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Phone as it is compared: the last ten digits, or '' when there are none. */
export function normalizePhone(phone: string | null | undefined): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

export function normalizeTaxId(value: string | null | undefined): string {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * The PAN a supplier is registered under: its own PAN when that is well
 * formed, else the one inside a valid GSTIN. Empty when neither is usable.
 */
export function supplierPan(record: { panNumber?: string | null; gstNumber?: string | null }): string {
  const pan = normalizeTaxId(record.panNumber);
  if (/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) return pan;
  return describeGstin(record.gstNumber)?.pan ?? '';
}

/**
 * Whether two suppliers' tax registrations say they are different businesses.
 *
 * A PAN belongs to one legal entity: the same business in two states has two
 * GSTINs but one PAN, and that case is caught as a PAN clash. Two known and
 * different PANs therefore settle it, however alike the names look —
 * "BRS ELECTRONICS" and "BHARDWAJ ELECTRONICS" score 0.65 on letters, all
 * from the word they share. A similar name is only evidence when at least
 * one side has no registration to compare.
 */
export function provablyDifferentBusinesses(
  a: { panNumber?: string | null; gstNumber?: string | null },
  b: { panNumber?: string | null; gstNumber?: string | null },
): boolean {
  const left = supplierPan(a);
  const right = supplierPan(b);
  return left !== '' && right !== '' && left !== right;
}

/**
 * Whether two records are one business's separate GST registrations: the same
 * PAN inside two different, valid GSTINs. Both are needed on file, because
 * each is billed under its own GSTIN.
 */
export function separateRegistrations(a: { gstNumber?: string | null }, b: { gstNumber?: string | null }): boolean {
  const left = describeGstin(a.gstNumber);
  const right = describeGstin(b.gstNumber);
  return left !== null && right !== null && left.pan === right.pan && left.gstin !== right.gstin;
}

function trigrams(value: string): Set<string> {
  const padded = `  ${value} `;
  const out = new Set<string>();
  for (let i = 0; i < padded.length - 2; i++) out.add(padded.slice(i, i + 3));
  return out;
}

/**
 * How alike two names are, 0 to 1, by Dice coefficient over trigrams.
 *
 * Falls back to an exact check for names too short to have trigrams worth
 * comparing, where the measure is meaningless.
 */
export function nameSimilarity(a: string, b: string): number {
  const left = normalizeCompanyName(a);
  const right = normalizeCompanyName(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 3 || right.length < 3) return left === right ? 1 : 0;

  const l = trigrams(left);
  const r = trigrams(right);
  let shared = 0;
  for (const gram of l) if (r.has(gram)) shared += 1;
  return (2 * shared) / (l.size + r.size);
}

/**
 * Alike enough to be worth a second look.
 *
 * Set where a missing word or a swapped letter still matches but two
 * genuinely different businesses mostly do not. Tuned against the shop's
 * own creditor list.
 */
export const SIMILAR_NAME_THRESHOLD = 0.62;

/** A supplier already on file, as the checker needs to see it. */
export interface ExistingDistributor {
  id: string;
  companyName: string;
  phone?: string | null;
  gstNumber?: string | null;
  panNumber?: string | null;
  bankAccountNumber?: string | null;
}

/** A supplier about to be added, as the checker needs to see it. */
export interface CandidateDistributor {
  /** Spreadsheet row, where the candidate came from one. */
  rowNumber?: number;
  companyName: string;
  phone?: string | null;
  gstNumber?: string | null;
  panNumber?: string | null;
  bankAccountNumber?: string | null;
  /**
   * The record being edited, which is never its own duplicate. Details left
   * out are taken as they are on file, and nothing it already shares with
   * another record is held against the edit.
   */
  excludeId?: string;
}

export type DuplicateField = 'gstNumber' | 'panNumber' | 'phone' | 'bankAccountNumber';

export interface DuplicateClash {
  field: DuplicateField;
  value: string;
  existingId: string;
  existingName: string;
}

export interface SimilarName {
  existingId: string;
  existingName: string;
  /** 0 to 1. A letter-overlap score, unless `reason` says otherwise. */
  score: number;
  /**
   * Set when the letters were inconclusive and a model was asked instead —
   * a few words on why it thinks these are the same business.
   */
  reason?: string;
}

export interface DuplicateReport {
  rowNumber?: number;
  companyName: string;
  /** Same party twice. Has to be sorted out before the record can be added. */
  clashes: DuplicateClash[];
  /** Might be the same supplier spelled twice. Worth a look, not a block. */
  similar: SimilarName[];
}

const FIELD_LABEL: Record<DuplicateField, string> = {
  gstNumber: 'GSTIN',
  panNumber: 'PAN',
  phone: 'phone number',
  bankAccountNumber: 'bank account',
};

export const duplicateFieldLabel = (field: DuplicateField) => FIELD_LABEL[field];

type Identity = Omit<ExistingDistributor, 'id'>;

/** Each identifying detail as it is compared, so spelling never matters. */
const comparable = (record: Identity): Record<DuplicateField, string> => ({
  gstNumber: normalizeTaxId(record.gstNumber),
  // The GSTIN carries the PAN, so a record with only a GSTIN still has one.
  panNumber: normalizeTaxId(record.panNumber) || (describeGstin(record.gstNumber)?.pan ?? ''),
  phone: normalizePhone(record.phone),
  bankAccountNumber: normalizeTaxId(record.bankAccountNumber),
});

const FIELDS = Object.keys(FIELD_LABEL) as DuplicateField[];

/**
 * Check candidates against what is on file, and against each other.
 *
 * Candidates are compared to earlier candidates too: a sheet that lists the
 * same GSTIN on rows 12 and 90 is just as much a problem as one that
 * clashes with the database, and only saying so after the first row is
 * imported would be too late.
 */
export function findDuplicateDistributors(
  candidates: CandidateDistributor[],
  existing: ExistingDistributor[],
): DuplicateReport[] {
  const byValue: Record<DuplicateField, Map<string, ExistingDistributor[]>> = {
    gstNumber: new Map(), panNumber: new Map(), phone: new Map(), bankAccountNumber: new Map(),
  };
  const remember = (row: ExistingDistributor) => {
    const values = comparable(row);
    for (const field of FIELDS) {
      if (!values[field]) continue;
      const known = byValue[field].get(values[field]);
      if (known) known.push(row);
      else byValue[field].set(values[field], [row]);
    }
  };
  existing.forEach(remember);
  const byId = new Map(existing.map((row) => [row.id, row]));

  const clashesOf = (record: Identity, ownId?: string): DuplicateClash[] => {
    const values = comparable(record);
    const clashes = FIELDS.flatMap((field) => {
      if (!values[field]) return [];
      const hit = byValue[field].get(values[field])?.find((row) => row.id !== ownId && !separateRegistrations(record, row));
      return hit ? [{ field, value: values[field], existingId: hit.id, existingName: hit.companyName }] : [];
    });
    // A PAN read out of a GSTIN that already clashes is the same fact told twice.
    return !record.panNumber && clashes.some((c) => c.field === 'gstNumber') ? clashes.filter((c) => c.field !== 'panNumber') : clashes;
  };

  // Earlier rows of this same batch count as "already there" for later ones.
  const seenInBatch: ExistingDistributor[] = [];

  return candidates.map((given) => {
    const self = given.excludeId ? byId.get(given.excludeId) : undefined;
    const candidate: CandidateDistributor = { ...self, ...given };
    if (self) {
      for (const field of FIELDS) if (given[field] === undefined) candidate[field] = self[field];
    }

    const already = new Set(self ? clashesOf(self, self.id).map((c) => `${c.field}|${c.existingId}`) : []);
    const clashes = clashesOf(candidate, given.excludeId).filter((c) => !already.has(`${c.field}|${c.existingId}`));

    // Names close enough to be the same supplier written twice.
    const similar: SimilarName[] = [];
    const renamed = !self || normalizeCompanyName(self.companyName) !== normalizeCompanyName(candidate.companyName);
    for (const row of renamed ? [...existing, ...seenInBatch] : []) {
      if (row.id === given.excludeId) continue;
      // A hard clash already says more than a similar name would.
      if (clashes.some((c) => c.existingId === row.id)) continue;
      // Registered as different businesses: a shared word is not a match.
      if (provablyDifferentBusinesses(candidate, row)) continue;
      const score = nameSimilarity(candidate.companyName, row.companyName);
      if (score >= SIMILAR_NAME_THRESHOLD) {
        similar.push({ existingId: row.id, existingName: row.companyName, score });
      }
    }
    similar.sort((a, b) => b.score - a.score);

    // This candidate is now something later rows can clash with.
    const asExisting: ExistingDistributor = {
      id: `candidate:${candidate.rowNumber ?? seenInBatch.length}`,
      companyName: candidate.companyName,
      phone: candidate.phone,
      gstNumber: candidate.gstNumber,
      panNumber: candidate.panNumber,
      bankAccountNumber: candidate.bankAccountNumber,
    };
    remember(asExisting);
    seenInBatch.push(asExisting);

    return {
      rowNumber: candidate.rowNumber,
      companyName: candidate.companyName,
      clashes,
      // Three is enough to recognise the one you meant.
      similar: similar.slice(0, 3),
    };
  });
}
