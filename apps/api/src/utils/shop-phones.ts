import { isValidPhone, normalizePhone } from '@retailerp/shared-utils';

/**
 * A shop can list several numbers in its one phone field; the supplier and customer records that
 * stand for it hold one number and an alternate, 15 characters each. Mobiles come first, because
 * a list may start with a landline or a mistyped number.
 */
export function shopContactPhones(phone: string | null | undefined): { phone: string; altPhone: string | null } {
  const listed = String(phone ?? '').split(/[,/;|&\n]+/).map((part) => part.trim()).filter(Boolean);
  const mobiles = [...new Set(listed.map(normalizePhone).filter(isValidPhone))];
  return { phone: mobiles[0] ?? listed[0]?.slice(0, 15) ?? '', altPhone: mobiles[1] ?? null };
}
