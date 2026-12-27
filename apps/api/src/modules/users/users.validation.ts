import { z } from 'zod';

export const createUserSchema = z.object({
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .max(100)
    .regex(/^\S+$/, 'Username cannot contain spaces'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
  fullName: z.string().min(1, 'Full name is required').max(200),
  email: z.string().email('Invalid email format').max(255).nullable().optional(),
  phone: z.string().min(1, 'Phone is required').max(15),
  /** The role to give, by ID (any role) or by code (the standard ones). */
  roleId: z.string().uuid('Role ID must be a valid UUID').optional(),
  role: z
    .enum(['admin', 'accountant', 'others', 'employee'], {
      errorMap: () => ({ message: 'Role must be one of: admin, accountant, others, employee' }),
    })
    .optional(),
  isMobileOnly: z.boolean().optional().default(false),
  shopIds: z
    .array(z.string().uuid('Each shop ID must be a valid UUID'))
    .min(1, 'At least one shop must be assigned'),
}).refine((body) => !!body.role !== !!body.roleId, { message: 'Choose one role', path: ['roleId'] });

export const updateUserSchema = z.object({
  fullName: z.string().min(1).max(200).optional(),
  email: z.string().email('Invalid email format').max(255).nullable().optional(),
  phone: z.string().max(15).optional(),
  // Permissions come from the assigned role (PUT /roles/users/:userId/role), not this label.
  role: z
    .undefined({ errorMap: () => ({ message: 'Change a role with PUT /api/v1/roles/users/:userId/role' }) })
    .optional(),
  isMobileOnly: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

export const assignShopsSchema = z.object({
  shopIds: z
    .array(z.string().uuid('Each shop ID must be a valid UUID'))
    .min(1, 'At least one shop must be assigned'),
});

export const userIdParamSchema = z.object({
  id: z.string().uuid('User ID must be a valid UUID'),
});
