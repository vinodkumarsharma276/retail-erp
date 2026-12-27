/**
 * The first detail a product type insists on that a unit lacks, or null.
 *
 * Some types list `brand` among their details, where its options feed the brand dropdown. The
 * brand itself is a field of the unit, checked with the rest of the request, so it is not asked
 * for a second time here.
 */
export function missingRequiredAttribute(
  attributes: Array<{ attributeName: string; attributeLabel: string; isRequired: boolean }>,
  values: Record<string, unknown> = {},
): string | null {
  const missing = attributes.find((attr) => {
    const value = values[attr.attributeName];
    return attr.isRequired && attr.attributeName !== 'brand' && (value === undefined || value === null || value === '');
  });
  return missing?.attributeLabel ?? null;
}
