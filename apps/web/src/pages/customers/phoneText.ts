import { formatPhone } from '@retailerp/shared-utils';

/** The API leaves phones out for people who may not see them; a customer can also have none. */
export function phoneText(phone: string | null | undefined): string {
  if (phone === undefined) return 'Hidden';
  return phone ? formatPhone(phone) : '-';
}