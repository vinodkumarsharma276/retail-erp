import { z } from 'zod';

export const loginSchema = z.object({
  username: z.string().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required'),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

/** Optional: the access token already says which session to end. */
export const logoutSchema = z.object({ refreshToken: z.string().optional() }).nullish();

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required'),
    newPassword: z
      .string()
      .min(8, 'New password must be at least 8 characters')
      .max(200, 'New password is too long'),
  })
  .refine((body) => body.newPassword !== body.currentPassword, {
    message: 'New password must be different from the current one',
    path: ['newPassword'],
  });

export const switchShopSchema = z.object({
  shopId: z.string().uuid('Shop ID must be a valid UUID'),
});
