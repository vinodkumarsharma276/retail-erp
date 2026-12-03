import { prisma, tenantStamped } from '../../config/database.js';
import type { Prisma } from '@prisma/client';
import { catalogService } from '../catalog/catalog.service.js';
import { describeChanges } from './products.changes.js';
import { summariseSpecs } from './products.specs.js';

/** A re-file that cannot be made: same category, or one that does not exist. */
export class RefileError extends Error {}

/**
 * A category and every category under it, at any depth.
 *
 * Choosing "TV" has to show the LED and OLED sets filed under it, and
 * "Small Appliances" the steam presses filed under Iron. The stored path
 * ("tv.led-tv") says what lies under what.
 */
async function categoryWithDescendants(categoryId: string): Promise<string[]> {
  const category = await prisma.productCategory.findUnique({
    where: { id: categoryId },
    select: { id: true, path: true },
  });
  if (!category) return [categoryId];
  const below = await prisma.productCategory.findMany({
    where: { path: { startsWith: `${category.path}.` } },
    select: { id: true },
  });
  return [category.id, ...below.map((c) => c.id)];
}

export const productsService = {
  /**
   * List products with pagination/filters.
   *
   * `scope` supports two modes:
   *  - single shop: `{ shopId: string }` (default)
   *  - all shops the user has access to: `{ shopId, shopIds: string[] }`
   *    — used when the user picks "All Shops" in the header (gated by
   *    the `shops.view_all` permission in the middleware).
   */
  async list(
    scope: { shopId: string; shopIds?: string[] },
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      categoryId?: string;
      status?: string;
      brand?: string;
      search?: string;
      dateFrom?: string;
      dateTo?: string;
    },
  ) {
    const where: Prisma.ProductWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds } }
        : { shopId: scope.shopId };

    if (filters.categoryId) {
      where.categoryId = { in: await categoryWithDescendants(filters.categoryId) };
    }

    if (filters.status) {
      where.status = filters.status as any;
    }

    if (filters.brand) {
      where.brand = { contains: filters.brand, mode: 'insensitive' };
    }

    if (filters.search) {
      const orClauses: Prisma.ProductWhereInput[] = [
        { modelNumber: { contains: filters.search, mode: 'insensitive' } },
        { brand: { contains: filters.search, mode: 'insensitive' } },
        { serialNumber: { contains: filters.search, mode: 'insensitive' } },
      ];
      // IMEI search — when the query looks like a full IMEI (15 digits),
      // also match products whose `dynamicAttributes.imeiNumbers` array
      // contains that exact value. Used so staff can find a phone in
      // stock by typing/scanning the IMEI off the box.
      if (/^\d{15}$/.test(filters.search)) {
        orClauses.push({
          dynamicAttributes: {
            path: ['imeiNumbers'],
            array_contains: filters.search,
          } as any,
        });
      }
      where.OR = orClauses;
    }

    // Filter by purchase invoice date (date of purchase). Only matches
    // products that are linked to a Purchase with an invoiceDate in range.
    if (filters.dateFrom || filters.dateTo) {
      const invoiceDate: Prisma.DateTimeFilter = {};
      if (filters.dateFrom) invoiceDate.gte = new Date(filters.dateFrom);
      if (filters.dateTo) {
        const to = new Date(filters.dateTo);
        to.setHours(23, 59, 59, 999);
        invoiceDate.lte = to;
      }
      where.purchase = { is: { invoiceDate } };
    }

    const [products, totalItems] = await Promise.all([
      prisma.product.findMany({
        where,
        include: {
          category: {
            select: { id: true, name: true, slug: true, path: true },
          },
          distributor: {
            select: { id: true, companyName: true },
          },
          purchase: {
            select: { id: true, invoiceDate: true, invoiceNumber: true },
          },
          shop: {
            select: { id: true, name: true, code: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: filters.skip,
        take: filters.take,
      }),
      prisma.product.count({ where }),
    ]);

    return { products, totalItems };
  },

  /**
   * List products grouped by (shopId, categoryId, brand, modelNumber, status).
   * Same filters as `list`. Each group includes the unit count and price
   * range; the UI can lazy-fetch the individual units via `list` filtered
   * by brand+model+category when the row is expanded.
   */
  async listGrouped(
    scope: { shopId: string; shopIds?: string[] },
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      categoryId?: string;
      status?: string;
      brand?: string;
      search?: string;
      dateFrom?: string;
      dateTo?: string;
    },
  ) {
    const where: Prisma.ProductWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds } }
        : { shopId: scope.shopId };

    if (filters.categoryId) {
      where.categoryId = { in: await categoryWithDescendants(filters.categoryId) };
    }
    if (filters.status) where.status = filters.status as any;
    if (filters.brand) where.brand = { contains: filters.brand, mode: 'insensitive' };
    if (filters.search) {
      const orClauses: Prisma.ProductWhereInput[] = [
        { modelNumber: { contains: filters.search, mode: 'insensitive' } },
        { brand: { contains: filters.search, mode: 'insensitive' } },
        { serialNumber: { contains: filters.search, mode: 'insensitive' } },
      ];
      if (/^\d{15}$/.test(filters.search)) {
        orClauses.push({
          dynamicAttributes: { path: ['imeiNumbers'], array_contains: filters.search } as any,
        });
      }
      where.OR = orClauses;
    }
    if (filters.dateFrom || filters.dateTo) {
      const invoiceDate: Prisma.DateTimeFilter = {};
      if (filters.dateFrom) invoiceDate.gte = new Date(filters.dateFrom);
      if (filters.dateTo) {
        const to = new Date(filters.dateTo);
        to.setHours(23, 59, 59, 999);
        invoiceDate.lte = to;
      }
      where.purchase = { is: { invoiceDate } };
    }

    // Aggregate in DB. Group by the natural key so each group is one
    // model line in a particular shop with a particular status.
    const groups = await prisma.product.groupBy({
      by: ['shopId', 'categoryId', 'brand', 'modelNumber', 'status'],
      where,
      _count: { _all: true },
      _min: { mrp: true, purchasePrice: true, createdAt: true },
      _max: { mrp: true, purchasePrice: true, createdAt: true },
      orderBy: [{ _max: { createdAt: 'desc' } }],
    });

    const totalItems = groups.length;
    const pageSlice = groups.slice(filters.skip, filters.skip + filters.take);

    // Hydrate referenced shop + category names in one shot.
    const shopIds = [...new Set(pageSlice.map((g) => g.shopId))];
    const categoryIds = [...new Set(pageSlice.map((g) => g.categoryId))];
    const [shops, categories] = await Promise.all([
      prisma.shop.findMany({
        where: { id: { in: shopIds } },
        select: { id: true, name: true, code: true },
      }),
      prisma.productCategory.findMany({
        where: { id: { in: categoryIds } },
        select: {
          id: true, name: true, slug: true, path: true,
          // Required details, so a unit missing one counts as incomplete.
          attributes: {
            where: { isActive: true, isRequired: true, attributeType: { not: 'checkbox' } },
            select: { attributeName: true },
          },
        },
      }),
    ]);
    const shopMap = new Map(shops.map((s) => [s.id, s]));
    const categoryMap = new Map(categories.map(({ attributes: _required, ...c }) => [c.id, c]));
    // The brand has its own column, and IMEIs are checked when stock arrives.
    const requiredDetails = new Map(
      categories.map((c) => [
        c.id,
        c.attributes.map((a) => a.attributeName).filter((name) => name !== 'brand' && name !== 'imeiNumbers'),
      ]),
    );

    // How many units of each group are still missing something. A sheet says
    // what was bought and little else, so these gaps are normal and need to
    // be visible on the list rather than only inside each unit. Counted for
    // the page being shown, never the whole table.
    const groupKey = (g: { shopId: string; categoryId: string; brand: string; modelNumber: string; status: string }) =>
      [g.shopId, g.categoryId, g.brand, g.modelNumber, g.status].join("|");
    const incomplete = new Map<string, { model: number; price: number; specs: number }>();
    const specsByGroup = new Map<string, Array<Record<string, unknown>>>();
    if (pageSlice.length > 0) {
      const units = await prisma.product.findMany({
        where: {
          AND: [
            where,
            {
              OR: pageSlice.map((g) => ({
                shopId: g.shopId,
                categoryId: g.categoryId,
                brand: g.brand,
                modelNumber: g.modelNumber,
                status: g.status,
              })),
            },
          ],
        },
        select: {
          shopId: true, categoryId: true, brand: true, modelNumber: true, status: true,
          dynamicAttributes: true,
        },
      });
      const BOOKKEEPING = new Set([
        'importedFrom', 'priceNotSet', 'modelNotSet', 'isDemoUnit',
        'mrpSuggestion', 'specsLookedUpAt', 'needsReview', 'imeiNumbers',
      ]);
      for (const unit of units) {
        const key = groupKey(unit);
        const entry = incomplete.get(key) ?? { model: 0, price: 0, specs: 0 };
        const attributes = (unit.dynamicAttributes ?? {}) as Record<string, unknown>;
        if (attributes.modelNotSet === true) entry.model += 1;
        if (attributes.priceNotSet === true) entry.price += 1;
        const hasSpecs = Object.entries(attributes).some(
          ([k, v]) => !BOOKKEEPING.has(k) && v !== null && v !== undefined && v !== '',
        );
        const missesRequired = (requiredDetails.get(unit.categoryId) ?? []).some(
          (name) => attributes[name] === null || attributes[name] === undefined || String(attributes[name]).trim() === '',
        );
        if (!hasSpecs || missesRequired) entry.specs += 1;
        incomplete.set(key, entry);
        const seen = specsByGroup.get(key) ?? [];
        seen.push(attributes);
        specsByGroup.set(key, seen);
      }
    }

    const rows = pageSlice.map((g) => ({
      shopId: g.shopId,
      shop: shopMap.get(g.shopId) ?? null,
      categoryId: g.categoryId,
      category: categoryMap.get(g.categoryId) ?? null,
      brand: g.brand,
      modelNumber: g.modelNumber,
      status: g.status,
      quantity: g._count._all,
      needsAttention: incomplete.get(groupKey(g)) ?? { model: 0, price: 0, specs: 0 },
      specs: summariseSpecs(specsByGroup.get(groupKey(g)) ?? []),
      mrpMin: g._min.mrp,
      mrpMax: g._max.mrp,
      purchasePriceMin: g._min.purchasePrice,
      purchasePriceMax: g._max.purchasePrice,
      oldestPurchase: g._min.createdAt,
      latestPurchase: g._max.createdAt,
    }));

    return { groups: rows, totalItems };
  },

  /**
   * File every unit of one model under another category.
   *
   * An import can guess a model's category wrong; fixing it one unit at a
   * time would take as many edits as units bought. Every unit of the model,
   * whatever its status, in every shop the person works in, moves at once,
   * each with a line in its history. The stored answer for the sheet names
   * of that model is corrected too, so the next import files it right.
   */
  async refileModel(
    shopIds: string[],
    input: { fromCategoryId: string; toCategoryId: string; brand: string; modelNumber: string },
    performedBy?: string | null,
  ) {
    if (input.fromCategoryId === input.toCategoryId) {
      throw new RefileError('Choose a different category');
    }
    const [from, to] = await Promise.all([
      prisma.productCategory.findUnique({ where: { id: input.fromCategoryId }, select: { id: true, name: true } }),
      prisma.productCategory.findFirst({ where: { id: input.toCategoryId, isActive: true }, select: { id: true, name: true } }),
    ]);
    if (!to) throw new RefileError('Category not found');

    const sameModel = {
      categoryId: input.fromCategoryId,
      brand: { equals: input.brand, mode: 'insensitive' as const },
      modelNumber: { equals: input.modelNumber, mode: 'insensitive' as const },
    };
    const units = await prisma.product.findMany({
      where: { ...sameModel, shopId: { in: shopIds } },
      select: { id: true },
    });
    if (units.length === 0) return { moved: 0, remembered: 0 };

    return prisma.$transaction(async (tx) => {
      await tx.product.updateMany({
        where: { id: { in: units.map((u) => u.id) } },
        data: { categoryId: to.id },
      });
      const note = `Category: ${from?.name ?? 'unknown'} → ${to.name} (every unit of ${input.brand} ${input.modelNumber} re-filed together)`;
      await tx.productAuditTrail.createMany({
        data: units.map((unit) =>
          tenantStamped<Prisma.ProductAuditTrailUncheckedCreateInput>({
            productId: unit.id,
            eventType: 'edited',
            notes: note,
            performedBy: performedBy ?? null,
          }),
        ),
      });
      const remembered = await tx.importItemClassification.updateMany({
        where: sameModel,
        data: { categoryId: to.id, decidedBy: 'user' },
      });
      return { moved: units.length, remembered: remembered.count };
    });
  },

  /**
   * How many units each category holds, for the list's category picker: it
   * opens on the first category that has stock rather than on everything.
   */
  async countByCategory(scope: { shopId: string; shopIds?: string[] }, status?: string) {
    const where: Prisma.ProductWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds } }
        : { shopId: scope.shopId };
    if (status) where.status = status as any;
    const groups = await prisma.product.groupBy({
      by: ['categoryId'],
      where,
      _count: { _all: true },
    });
    return Object.fromEntries(groups.map((g) => [g.categoryId, g._count._all]));
  },

  async globalSearch(
    scope: { shopId: string; shopIds?: string[] },
    query: string,
  ) {
    const orClauses: Prisma.ProductWhereInput[] = [
      { modelNumber: { contains: query, mode: 'insensitive' } },
      { brand: { contains: query, mode: 'insensitive' } },
      { serialNumber: { contains: query, mode: 'insensitive' } },
    ];
    // Match on a stored IMEI when the query is a full 15-digit value.
    if (/^\d{15}$/.test(query)) {
      orClauses.push({
        dynamicAttributes: {
          path: ['imeiNumbers'],
          array_contains: query,
        } as any,
      });
    }

    const products = await prisma.product.findMany({
      where: {
        ...(scope.shopIds && scope.shopIds.length > 0
          ? { shopId: { in: scope.shopIds } }
          : { shopId: scope.shopId }),
        OR: orClauses,
      },
      include: {
        category: {
          select: { id: true, name: true, slug: true, path: true },
        },
        purchase: {
          select: { id: true, invoiceNumber: true, invoiceDate: true, gstAmount: true, totalAmount: true, discountAmount: true },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50, // Limit search results
    });

    return products;
  },

  async getById(id: string) {
    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        category: {
          include: {
            attributes: {
              where: { isActive: true },
              orderBy: { displayOrder: 'asc' },
            },
          },
        },
        distributor: {
          select: { id: true, companyName: true, contactPerson: true },
        },
        purchase: {
          select: { id: true, invoiceNumber: true, invoiceDate: true, gstAmount: true, totalAmount: true, discountAmount: true },
        },
        creator: {
          select: { id: true, username: true, fullName: true },
        },
        auditTrail: {
          orderBy: { createdAt: 'desc' },
          include: {
            performer: {
              select: { id: true, username: true, fullName: true },
            },
          },
        },
      },
    });

    return product;
  },

  async create(shopId: string, data: {
    categoryId: string;
    brand: string;
    modelNumber: string;
    serialNumber?: string | null;
    mrp: number;
    sellingPrice?: number;
    purchasePrice: number;
    color?: string | null;
    weightKg?: number | null;
    distributorId?: string | null;
    warrantyMonths?: number | null;
    barcode?: string | null;
    notes?: string | null;
    dynamicAttributes?: Record<string, unknown>;
  }, userId: string) {
    // Validate category exists
    const category = await prisma.productCategory.findUnique({
      where: { id: data.categoryId },
      include: {
        attributes: {
          where: { isActive: true },
        },
      },
    });
    if (!category) {
      throw new Error('Category not found');
    }

    // Validate dynamicAttributes against category attributes
    const dynamicAttributes = data.dynamicAttributes ?? {};
    /**
     * A unit can arrive before anybody has priced it.
     *
     * It is held at its MRP, or at cost when there is none, and marked so
     * the product list shows it as still to be priced — the same treatment
     * an imported unit gets, so the two look alike wherever they are read.
     */
    const priced = data.sellingPrice != null && data.sellingPrice > 0;
    const sellingPrice = priced ? data.sellingPrice! : data.mrp || data.purchasePrice;
    if (!priced) dynamicAttributes.priceNotSet = true;
    const requiredAttrs = category.attributes.filter((a) => a.isRequired);
    for (const attr of requiredAttrs) {
      const value = dynamicAttributes[attr.attributeName];
      if (value === undefined || value === null || value === '') {
        throw new Error(`Required attribute "${attr.attributeLabel}" is missing`);
      }
    }

    // The supplier has to be this shop's: each shop keeps its own.
    if (data.distributorId) {
      const distributor = await prisma.distributor.findFirst({
        where: { id: data.distributorId, shopId },
      });
      if (!distributor) {
        throw new Error('Distributor not found');
      }
    }

    // Calculate warranty expiry if warrantyMonths provided
    let warrantyExpiry: Date | undefined;
    if (data.warrantyMonths && data.warrantyMonths > 0) {
      warrantyExpiry = new Date();
      warrantyExpiry.setMonth(warrantyExpiry.getMonth() + data.warrantyMonths);
    }

    const product = await prisma.product.create({
      data: tenantStamped<Prisma.ProductUncheckedCreateInput>({
        shopId,
        categoryId: data.categoryId,
        brand: data.brand,
        modelNumber: data.modelNumber,
        serialNumber: data.serialNumber ?? null,
        mrp: data.mrp,
        sellingPrice,
        purchasePrice: data.purchasePrice,
        color: data.color ?? null,
        weightKg: data.weightKg ?? null,
        distributorId: data.distributorId ?? null,
        status: 'in_stock',
        dynamicAttributes: dynamicAttributes as any,
        warrantyMonths: data.warrantyMonths ?? null,
        warrantyExpiry: warrantyExpiry ?? null,
        barcode: data.barcode ?? null,
        notes: data.notes ?? null,
        createdBy: userId,
      }),
      include: {
        category: {
          select: { id: true, name: true, slug: true, path: true },
        },
      },
    });

    // Create audit trail entry for purchase/creation
    await productsService.createAuditEntry(product.id, 'purchased', {
      toShopId: shopId,
      performedBy: userId,
      notes: 'Product added to inventory',
    });
    await catalogService.learn([{ categoryId: product.categoryId, brand: product.brand, model: product.modelNumber }]);

    return product;
  },

  async update(id: string, data: {
    categoryId?: string;
    brand?: string;
    modelNumber?: string;
    serialNumber?: string | null;
    mrp?: number;
    sellingPrice?: number;
    purchasePrice?: number;
    color?: string | null;
    weightKg?: number | null;
    distributorId?: string | null;
    warrantyMonths?: number | null;
    barcode?: string | null;
    notes?: string | null;
    dynamicAttributes?: Record<string, unknown>;
    status?: string;
  }, performedBy?: string | null) {
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }

    // Validate category if changed
    if (data.categoryId) {
      const category = await prisma.productCategory.findUnique({
        where: { id: data.categoryId },
      });
      if (!category) {
        throw new Error('Category not found');
      }
    }

    // A newly chosen supplier has to be the product's shop's. One left as it
    // was may be another shop's: a transferred unit keeps who first sold it.
    if (data.distributorId && data.distributorId !== existing.distributorId) {
      const distributor = await prisma.distributor.findFirst({
        where: { id: data.distributorId, shopId: existing.shopId },
      });
      if (!distributor) {
        throw new Error('Distributor not found');
      }
    }

    // Check for duplicate serial number within the same category
    if (data.serialNumber) {
      const categoryId = data.categoryId || existing.categoryId;
      const duplicate = await prisma.product.findFirst({
        where: {
          serialNumber: data.serialNumber,
          categoryId,
          id: { not: id },
        },
      });
      if (duplicate) {
        throw new Error(`Serial number "${data.serialNumber}" already exists for this product category`);
      }
    }

    // Recalculate warranty expiry if warrantyMonths changed
    const updateData: Record<string, unknown> = { ...data };
    if (data.warrantyMonths !== undefined) {
      if (data.warrantyMonths && data.warrantyMonths > 0) {
        const warrantyExpiry = new Date(existing.createdAt);
        warrantyExpiry.setMonth(warrantyExpiry.getMonth() + data.warrantyMonths);
        updateData.warrantyExpiry = warrantyExpiry;
      } else {
        updateData.warrantyExpiry = null;
      }
    }

    if (data.dynamicAttributes !== undefined) {
      updateData.dynamicAttributes = data.dynamicAttributes as any;
    }

    // The edit and the history line saying what it changed land together.
    const updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.product.update({
        where: { id },
        data: updateData as any,
        include: {
          category: {
            select: { id: true, name: true, slug: true, path: true },
          },
        },
      });

      const categoryIds = [...new Set([existing.categoryId, saved.categoryId])];
      const categories = await tx.productCategory.findMany({
        where: { id: { in: categoryIds } },
        select: { id: true, name: true, attributes: { select: { attributeName: true, attributeLabel: true } } },
      });
      const changes = describeChanges(existing, saved, {
        categoryNames: new Map(categories.map((c) => [c.id, c.name])),
        attributeLabels: new Map(
          categories.flatMap((c) => c.attributes.map((a) => [a.attributeName, a.attributeLabel] as [string, string])),
        ),
      });
      if (changes.length > 0) {
        await tx.productAuditTrail.create({
          data: tenantStamped<Prisma.ProductAuditTrailUncheckedCreateInput>({
            productId: id,
            eventType: 'edited',
            notes: changes.join('\n'),
            performedBy: performedBy ?? null,
          }),
        });
      }
      return saved;
    });
    await catalogService.learn([{ categoryId: updated.categoryId, brand: updated.brand, model: updated.modelNumber }]);

    return updated;
  },

  async getHistory(productId: string) {
    const product = await prisma.product.findUnique({
      where: { id: productId },
    });
    if (!product) {
      return null;
    }

    const history = await prisma.productAuditTrail.findMany({
      where: { productId },
      orderBy: { createdAt: 'desc' },
      include: {
        performer: {
          select: { id: true, username: true, fullName: true },
        },
      },
    });

    return history;
  },

  async canSell(productId: string) {
    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, status: true, shopId: true },
    });

    if (!product) {
      return null;
    }

    return {
      productId: product.id,
      canSell: product.status === 'in_stock',
      status: product.status,
      shopId: product.shopId,
    };
  },

  async createAuditEntry(productId: string, eventType: string, data: {
    fromShopId?: string | null;
    toShopId?: string | null;
    referenceId?: string | null;
    referenceType?: string | null;
    notes?: string | null;
    performedBy?: string | null;
  }) {
    const entry = await prisma.productAuditTrail.create({
      data: tenantStamped<Prisma.ProductAuditTrailUncheckedCreateInput>({
        productId,
        eventType,
        fromShopId: data.fromShopId ?? null,
        toShopId: data.toShopId ?? null,
        referenceId: data.referenceId ?? null,
        referenceType: data.referenceType ?? null,
        notes: data.notes ?? null,
        performedBy: data.performedBy ?? null,
      }),
    });

    return entry;
  },
};
