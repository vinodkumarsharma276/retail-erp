import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { day, prisma } from './fixtures';

/** The permission catalogue the world's roles pick from; once per file, before any world. */
export async function seedPermissions() {
  await prisma.permission.createMany({
    data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })),
    skipDuplicates: true,
  });
}

const BASE = ['distributors.list', 'products.list', 'products.detail', 'purchases.list', 'purchases.detail'];
const ROLES: Record<string, string[]> = {
  everything: ALL_PERMISSION_KEYS.filter((k) => k !== 'sales.view_sanitized'),
  // Sees a unit, but not what happened to it.
  noHistory: BASE,
  billedOnly: [...BASE, 'purchases.create'],
  unbilledOnly: [...BASE, 'purchases.create_unbilled'],
};

/** A tenant of its own with three shops; everyone works in A and B, and shop C is out of reach. */
export async function purchasesWorld(app: FastifyInstance) {
  const tag = randomUUID().slice(0, 8);
  const plan = await prisma.plan.upsert({ where: { code: 'purchases-test' }, update: {}, create: { code: 'purchases-test', name: 'All features' } });
  await prisma.planFeature.createMany({
    data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })),
    skipDuplicates: true,
  });
  const slug = `pur-${tag}`;
  const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: `Purchases ${tag}`, planId: plan.id } });
  const shop = async (code: string) =>
    (await prisma.shop.create({
      data: {
        tenantId, name: `${code} Shop`, code, gstNumber: `09${code}${tag.slice(0, 6).toUpperCase()}1Z5`, panNumber: 'AAAAA0000A',
        addressLine1: '1 Test Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999999',
      },
    })).id;
  const [shopA, shopB, shopC] = [await shop('SA'), await shop('SB'), await shop('SC')];

  const permissionId = new Map((await prisma.permission.findMany({ select: { id: true, key: true } })).map((p) => [p.key, p.id]));
  /** Everyone works in shops A and B; shop C is out of reach. */
  const user = async (role: keyof typeof ROLES, legacyRole: 'admin' | 'others' = 'others') => {
    const { id: roleId } = await prisma.role.create({ data: { tenantId, code: role, name: role } });
    await prisma.rolePermission.createMany({ data: ROLES[role].map((k) => ({ tenantId, roleId, permissionId: permissionId.get(k)! })) });
    const row = await prisma.user.create({
      data: { tenantId, username: `${role}-${tag}`, passwordHash: 'x', fullName: role, phone: '9999999999', role: legacyRole, roleId },
    });
    await prisma.userShop.createMany({ data: [shopA, shopB].map((shopId, i) => ({ tenantId, userId: row.id, shopId, isPrimary: i === 0 })) });
    return {
      id: row.id,
      token: app.jwt.sign({ userId: row.id, username: row.username, role: row.role, tenantId, shopId: shopA, isMobileOnly: false }),
    };
  };
  const boss = await user('everything', 'admin');

  const category = (await prisma.productCategory.create({ data: { tenantId, name: 'Fans', slug: `fans-${tag}`, path: `fans-${tag}`, isLeaf: true } })).id;
  const supplier = async (shopId: string, companyName: string) =>
    (await prisma.distributor.create({
      data: {
        tenantId, shopId, companyName, contactPerson: 'Contact', phone: '9000000001',
        addressLine1: 'Market Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001',
      },
    })).id;
  /** A bill of one ₹800 unit, with the unit's history. */
  const bill = async (shopId: string, invoiceNumber: string, extra: Record<string, unknown> = {}) => {
    const distributorId = await supplier(shopId, `Supplier of ${invoiceNumber}`);
    const purchase = await prisma.purchase.create({
      data: { tenantId, shopId, distributorId, invoiceNumber, invoiceDate: day('2026-09-01'), totalAmount: 800, netAmount: 800, ...extra },
    });
    const product = await prisma.product.create({
      data: {
        tenantId, shopId, categoryId: category, distributorId, purchaseId: purchase.id, brand: 'Testbrand', modelNumber: 'TB-1',
        mrp: 1000, sellingPrice: 900, purchasePrice: 800, status: 'in_stock',
      },
    });
    await prisma.productAuditTrail.create({ data: { tenantId, productId: product.id, eventType: 'purchased', toShopId: shopId, notes: 'arrived' } });
    return { id: purchase.id, productId: product.id, distributorId };
  };

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, shopHeader: string, payload?: object, as: { token: string } = boss) =>
    app.inject({
      method, url: `/api/v1${url}`, payload,
      headers: { 'x-tenant-slug': slug, authorization: `Bearer ${as.token}`, 'x-shop-id': shopHeader },
    });

  return { tenantId, shopA, shopB, shopC, boss, user, category, supplier, bill, call };
}

export type World = Awaited<ReturnType<typeof purchasesWorld>>;

/** The body of a hand-entered bill. */
export const billed = (w: World, distributorId: string, totals: Record<string, number>, costs = [100, 250.5]) => ({
  distributorId, invoiceNumber: `INV-${randomUUID().slice(0, 6)}`, invoiceDate: '2026-09-10', ...totals,
  items: costs.map((purchasePrice) => ({ categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-2', mrp: 500, purchasePrice })),
});
