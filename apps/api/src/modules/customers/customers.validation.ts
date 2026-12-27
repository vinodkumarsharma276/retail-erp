import { z } from 'zod';
import { isValidAadhaar, isValidPhone, isValidPincode } from '@retailerp/shared-utils';

const ZONE_VALUES = ['East', 'West', 'North', 'South', 'Delhi', 'Ghaziabad', 'Noida'] as const;

const zoneSchema = z
  .preprocess((v) => (v === '' ? null : v), z.enum(ZONE_VALUES).nullable())
  .optional();

const gstNumberSchema = z
  .preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z
      .string()
      .regex(
        /^\d{2}[A-Z]{5}\d{4}[A-Z]{1}[A-Z\d]{1}[Z]{1}[A-Z\d]{1}$/,
        'Enter a valid 15-character GSTIN',
      )
      .nullable(),
  )
  .optional();

/** "+91 98765-43210" and "098765 43210" are written as the ten digits; anything else is left for the check. */
function tidyPhone(value: string) {
  const compact = value.replace(/[\s()-]/g, '');
  return /^(?:\+?91|0)?([6-9]\d{9})$/.exec(compact)?.[1] ?? compact;
}

/** Optional text that may be blank (stored as null) and otherwise has to pass `ok`. */
const optionalNumber = (tidy: (value: string) => string, ok: (value: string) => boolean, message: string) =>
  z
    .preprocess(
      (v) => (typeof v === 'string' ? tidy(v) || null : v),
      z.string().refine(ok, message).nullable(),
    )
    .optional();

const optionalText = (max: number) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim() || null : v), z.string().max(max).nullable()).optional();

const isLandline = (value: string) => /^0\d{9,10}$/.test(value);

export const createCustomerSchema = z.object({
  name: z.string({ invalid_type_error: 'Name is required' }).trim().min(1, 'Name is required').max(200),
  phone: z
    .string({ invalid_type_error: 'Phone is required' })
    .transform(tidyPhone)
    .refine(isValidPhone, 'Phone must be a 10-digit mobile number starting with 6, 7, 8 or 9'),
  altPhone: optionalNumber(
    tidyPhone,
    (v) => isValidPhone(v) || isLandline(v),
    'Alternate phone must be a 10-digit mobile, or a landline with its STD code (0120 2345678)',
  ),
  aadhaarNumber: optionalNumber((v) => v.replace(/[\s-]/g, ''), isValidAadhaar, 'Aadhaar must be 12 digits'),
  addressLine1: optionalText(255),
  addressLine2: optionalText(255),
  city: optionalText(100),
  state: optionalText(100),
  pincode: optionalNumber((v) => v.trim(), isValidPincode, 'Pincode must be 6 digits'),
  zone: zoneSchema,
  customerType: z.enum(['individual', 'business']).optional(),
  businessName: optionalText(200),
  gstNumber: gstNumberSchema,
  isGuarantor: z.boolean().optional(),
  guarantorId: z.preprocess((v) => v || null, z.string().uuid('Guarantor ID must be a valid UUID').nullable()).optional(),
  dynamicAttributes: z.record(z.unknown()).optional(),
});

const anyText = z.string().max(255).nullable().optional();

/**
 * Only the shape is checked here: older customers hold values today's rules
 * refuse (no phone, a short Aadhaar), and they must stay editable. The service
 * checks the fields that really change against `createCustomerSchema`.
 */
export const updateCustomerSchema = z.object({
  name: anyText,
  phone: anyText,
  altPhone: anyText,
  aadhaarNumber: anyText,
  addressLine1: anyText,
  addressLine2: anyText,
  city: anyText,
  state: anyText,
  pincode: anyText,
  zone: anyText,
  customerType: anyText,
  businessName: anyText,
  gstNumber: anyText,
  isGuarantor: z.boolean().optional(),
  guarantorId: anyText,
  dynamicAttributes: z.record(z.unknown()).optional(),
});
export type CustomerUpdateInput = z.infer<typeof updateCustomerSchema>;

export const customerListQuerySchema = z.object({
  page: z.string().optional(),
  pageSize: z.string().optional(),
  search: z.string().optional(),
  zone: z.string().optional(),
});

export const customerSearchSchema = z.object({
  query: z.string().min(2, 'Search query must be at least 2 characters'),
});
