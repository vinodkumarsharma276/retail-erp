import { z } from 'zod';
import { isValidGstin, isValidIFSC, isValidPAN, isValidPincode, normalizeGstin } from '@retailerp/shared-utils';

const upper = (value: string) => value.trim().toUpperCase();

export const updateShopSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(200).optional(),
  gstNumber: z.string().transform(normalizeGstin).refine(isValidGstin, 'Enter a valid 15-character GST number').optional(),
  panNumber: z.string().transform(upper).refine(isValidPAN, 'Enter a valid PAN, such as ABCDE1234F').optional(),
  addressLine1: z.string().trim().min(1, 'Address is required').max(255).optional(),
  addressLine2: z.string().max(255).nullable().optional(),
  city: z.string().trim().min(1, 'City is required').max(100).optional(),
  state: z.string().trim().min(1, 'State is required').max(100).optional(),
  pincode: z.string().trim().refine(isValidPincode, 'Enter a 6-digit pincode').optional(),
  phone: z.string().trim().min(1, 'Phone is required').max(200).optional(),
  email: z.string().email('Invalid email format').max(255).nullable().optional(),
  bankName: z.string().max(200).nullable().optional(),
  bankAccountNumber: z.string().max(20).nullable().optional(),
  bankIfsc: z.string().transform(upper).refine(isValidIFSC, 'Enter a valid IFSC, such as HDFC0001234').nullable().optional(),
  bankBranch: z.string().max(200).nullable().optional(),
  logoUrl: z.string().max(500).nullable().optional(),
  isActive: z.boolean().optional(),
});

export const shopIdParamSchema = z.object({
  id: z.string().uuid('Shop ID must be a valid UUID'),
});
