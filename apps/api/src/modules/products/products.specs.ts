/**
 * One line of the stock list stands for every unit of a model, so its
 * specification columns say what those units have in common: "55 inch" when
 * they agree, "6 GB / 8 GB" when a model was bought in two variants.
 *
 * Per-unit identifiers (IMEIs) and the import's own bookkeeping are not
 * specifications and are left out.
 */

const NOT_SPECS = new Set([
  'imeiNumbers',
  'importedFrom',
  'priceNotSet',
  'modelNotSet',
  'isDemoUnit',
  'mrpSuggestion',
  'specsLookedUpAt',
  'needsReview',
]);

/** Values shown before the rest are counted ("a / b / +3 more"). */
const SHOWN_VARIANTS = 2;

function asText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return '';
  return String(value).trim();
}

export function summariseSpecs(units: Array<Record<string, unknown>>): Record<string, string> {
  const values = new Map<string, string[]>();
  for (const unit of units) {
    for (const [key, raw] of Object.entries(unit ?? {})) {
      if (NOT_SPECS.has(key)) continue;
      const text = asText(raw);
      if (!text) continue;
      const seen = values.get(key) ?? [];
      if (!seen.some((v) => v.toLowerCase() === text.toLowerCase())) seen.push(text);
      values.set(key, seen);
    }
  }

  const summary: Record<string, string> = {};
  for (const [key, seen] of values) {
    const shown = seen.slice(0, SHOWN_VARIANTS).join(' / ');
    const rest = seen.length - SHOWN_VARIANTS;
    summary[key] = rest > 0 ? `${shown} / +${rest} more` : shown;
  }
  return summary;
}
