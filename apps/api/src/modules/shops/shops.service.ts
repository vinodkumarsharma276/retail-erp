import { prisma } from '../../config/database.js';
import { AccountRuleError, hasShop, loadStanding } from '../roles/owner-protection.js';

export const shopsService = {
  /** Every shop of the business, marking the ones this person may change. */
  async list(actorId: string) {
    const [actor, shops] = await Promise.all([
      loadStanding(actorId),
      prisma.shop.findMany({ orderBy: { name: 'asc' } }),
    ]);
    return shops.map((shop) => ({ ...shop, access: { edit: hasShop(actor, shop.id) } }));
  },

  async getById(id: string) {
    return prisma.shop.findUnique({ where: { id } });
  },

  /**
   * Lean shop record for everyone else — only the fields the frontend
   * invoice/PDF actually needs (no bank details).
   */
  async getPublicById(id: string) {
    return prisma.shop.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        code: true,
        gstNumber: true,
        panNumber: true,
        addressLine1: true,
        addressLine2: true,
        city: true,
        state: true,
        pincode: true,
        phone: true,
        email: true,
        logoUrl: true,
        isActive: true,
      },
    });
  },

  async update(actorId: string, id: string, data: {
    name?: string;
    gstNumber?: string;
    panNumber?: string;
    addressLine1?: string;
    addressLine2?: string | null;
    city?: string;
    state?: string;
    pincode?: string;
    phone?: string;
    email?: string | null;
    bankName?: string | null;
    bankAccountNumber?: string | null;
    bankIfsc?: string | null;
    bankBranch?: string | null;
    logoUrl?: string | null;
    isActive?: boolean;
  }) {
    // Verify shop exists
    const existing = await prisma.shop.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }
    if (!hasShop(await loadStanding(actorId), id)) {
      throw new AccountRuleError('Only an Owner can change a shop you do not have yourself');
    }

    const updated = await prisma.shop.update({
      where: { id },
      data,
    });

    return updated;
  },
};
