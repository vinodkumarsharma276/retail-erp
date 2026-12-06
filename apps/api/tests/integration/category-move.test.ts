import { describe, expect, it } from 'vitest';
import { tenantContext } from '../../src/config/tenant-context.js';
import { categoriesService, CategoryMoveError } from '../../src/modules/categories/categories.service.js';
import { productsService, RefileError } from '../../src/modules/products/products.service.js';
import { createInstallmentSale, prisma } from '../helpers/fixtures';

/**
 * M — Fixing where goods are filed after they are in stock.
 *
 * An import can file a type at the top level ("LED TV" beside "TV") or a
 * model under the wrong type. Both are fixed after the fact: a category is
 * moved with everything under it, or every unit of a model is re-filed at
 * once. The fixture tenant has exactly that first mistake: a top-level
 * "LED TV" holding a Samsung UA43T5310.
 */
describe('M. Moving categories and re-filing models', () => {
  it('M1 moving a category takes its sub-categories along, paths and levels included', async () => {
    const { tenantId } = await createInstallmentSale({ emis: [{ due: '2026-11-04', amount: 1000 }] });
    const run = <T>(fn: () => Promise<T>) => tenantContext.runAs(tenantId, fn);

    const appliances = await run(() => categoriesService.create({ name: 'Kitchen', slug: 'kitchen', parentId: null }));
    const fridge = await run(() => categoriesService.create({ name: 'Refrigerator', slug: 'refrigerator', parentId: null }));
    const freezer = await run(() =>
      categoriesService.create({ name: 'Deep Freezer', slug: 'deep-freezer', parentId: fridge.id, isLeaf: true }),
    );

    await run(() => categoriesService.update(fridge.id, { parentId: appliances.id }));

    const [movedFridge, movedFreezer, kitchen] = await Promise.all([
      prisma.productCategory.findUniqueOrThrow({ where: { id: fridge.id } }),
      prisma.productCategory.findUniqueOrThrow({ where: { id: freezer.id } }),
      prisma.productCategory.findUniqueOrThrow({ where: { id: appliances.id } }),
    ]);
    expect(movedFridge).toMatchObject({ parentId: appliances.id, level: 1, path: 'kitchen.refrigerator' });
    expect(movedFreezer).toMatchObject({ parentId: fridge.id, level: 2, path: 'kitchen.refrigerator.deep-freezer' });
    expect(kitchen.isLeaf).toBe(false);
  });

  it('M2 a top-level type moved under its family keeps its stock', async () => {
    const { tenantId, shopId } = await createInstallmentSale({ emis: [{ due: '2026-11-04', amount: 1000 }] });
    const run = <T>(fn: () => Promise<T>) => tenantContext.runAs(tenantId, fn);
    const led = await prisma.productCategory.findFirstOrThrow({ where: { tenantId, name: 'LED TV' } });

    const tv = await run(() => categoriesService.create({ name: 'TV', slug: 'tv', parentId: null }));
    await run(() => categoriesService.update(led.id, { parentId: tv.id }));

    // Choosing "TV" on the stock list now finds the set filed under LED TV.
    const { groups } = await run(() =>
      productsService.listGrouped({ shopId }, { skip: 0, take: 20, page: 1, pageSize: 20, categoryId: tv.id }),
    );
    expect(groups.map((g) => g.modelNumber)).toEqual(['UA43T5310']);
  });

  it('M3 refuses to move a category under itself or its own sub-category', async () => {
    const { tenantId } = await createInstallmentSale({ emis: [{ due: '2026-11-04', amount: 1000 }] });
    const run = <T>(fn: () => Promise<T>) => tenantContext.runAs(tenantId, fn);
    const fan = await run(() => categoriesService.create({ name: 'Fan', slug: 'fan', parentId: null }));
    const ceiling = await run(() =>
      categoriesService.create({ name: 'Ceiling Fan', slug: 'ceiling-fan', parentId: fan.id, isLeaf: true }),
    );

    await expect(run(() => categoriesService.update(fan.id, { parentId: fan.id }))).rejects.toThrow(CategoryMoveError);
    await expect(run(() => categoriesService.update(fan.id, { parentId: ceiling.id }))).rejects.toThrow(CategoryMoveError);
    expect((await prisma.productCategory.findUniqueOrThrow({ where: { id: fan.id } })).parentId).toBeNull();
  });

  it('M4 a model is re-filed in one go: every unit, its history, and the next import', async () => {
    const { tenantId, shopId, userId } = await createInstallmentSale({ emis: [{ due: '2026-11-04', amount: 1000 }] });
    const run = <T>(fn: () => Promise<T>) => tenantContext.runAs(tenantId, fn);
    const led = await prisma.productCategory.findFirstOrThrow({ where: { tenantId, name: 'LED TV' } });
    const qled = await run(() => categoriesService.create({ name: 'QLED TV', slug: 'qled-tv', parentId: null }));

    // A second unit of the same model, spelt differently, still in stock.
    await prisma.product.create({
      data: {
        tenantId, shopId, categoryId: led.id, brand: 'SAMSUNG', modelNumber: 'ua43t5310',
        mrp: 40000, sellingPrice: 38000, purchasePrice: 30000,
      },
    });
    // A different model in the same category stays where it is.
    const other = await prisma.product.create({
      data: {
        tenantId, shopId, categoryId: led.id, brand: 'LG', modelNumber: '32LR573B6LA',
        mrp: 20000, sellingPrice: 19000, purchasePrice: 15000,
      },
    });
    await prisma.importItemClassification.create({
      data: { tenantId, nameKey: 'sam led ua43t5310', rawName: 'SAM LED UA43T5310', categoryId: led.id, brand: 'Samsung', modelNumber: 'UA43T5310' },
    });

    const result = await run(() =>
      productsService.refileModel([shopId], {
        fromCategoryId: led.id, toCategoryId: qled.id, brand: 'Samsung', modelNumber: 'UA43T5310',
      }, userId),
    );

    expect(result).toEqual({ moved: 2, remembered: 1 });
    const units = await prisma.product.findMany({ where: { tenantId, modelNumber: { equals: 'UA43T5310', mode: 'insensitive' } } });
    expect(units.every((u) => u.categoryId === qled.id)).toBe(true);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: other.id } })).categoryId).toBe(led.id);

    const history = await prisma.productAuditTrail.findMany({ where: { tenantId, eventType: 'edited' } });
    expect(history).toHaveLength(2);
    expect(history[0].notes).toMatch(/^Category: LED TV → QLED TV/);
    expect(history[0].performedBy).toBe(userId);

    const remembered = await prisma.importItemClassification.findFirstOrThrow({ where: { tenantId, nameKey: 'sam led ua43t5310' } });
    expect(remembered).toMatchObject({ categoryId: qled.id, decidedBy: 'user' });
  });

  it('M5 only the shops given are touched, and a no-op move is refused', async () => {
    const { tenantId, shopId } = await createInstallmentSale({ emis: [{ due: '2026-11-04', amount: 1000 }] });
    const run = <T>(fn: () => Promise<T>) => tenantContext.runAs(tenantId, fn);
    const led = await prisma.productCategory.findFirstOrThrow({ where: { tenantId, name: 'LED TV' } });
    const qled = await run(() => categoriesService.create({ name: 'QLED TV', slug: 'qled-tv', parentId: null }));

    const elsewhere = await run(() =>
      productsService.refileModel(['some-other-shop'], {
        fromCategoryId: led.id, toCategoryId: qled.id, brand: 'Samsung', modelNumber: 'UA43T5310',
      }),
    );
    expect(elsewhere).toEqual({ moved: 0, remembered: 0 });
    expect((await prisma.product.findFirstOrThrow({ where: { tenantId, shopId } })).categoryId).toBe(led.id);

    await expect(
      run(() =>
        productsService.refileModel([shopId], {
          fromCategoryId: led.id, toCategoryId: led.id, brand: 'Samsung', modelNumber: 'UA43T5310',
        }),
      ),
    ).rejects.toThrow(RefileError);
  });
});
