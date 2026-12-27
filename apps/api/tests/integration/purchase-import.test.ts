import { describe, expect, it } from 'vitest';
import type { PurchaseImportRow } from '@retailerp/shared-types';
import { tenantContext } from '../../src/config/tenant-context.js';
import { purchaseImportService } from '../../src/modules/purchases/purchases.import.js';
import { DraftError, purchaseImportDrafts } from '../../src/modules/purchases/purchases.drafts.js';
import { createInstallmentSale, prisma, toNumber } from '../helpers/fixtures';

/**
 * A tenant with a TV category that requires a screen size and resolution, a
 * phone category that requires IMEIs, and two suppliers already on file.
 */
async function setup() {
  const base = await createInstallmentSale({ emis: [{ due: '2026-09-01', amount: 1000 }] });
  const { tenantId, shopId, userId } = base;
  const tv = await prisma.productCategory.findFirstOrThrow({ where: { tenantId, name: 'LED TV' } });
  await prisma.categoryAttribute.createMany({
    data: [
      { tenantId, categoryId: tv.id, attributeName: 'brand', attributeLabel: 'Brand', attributeType: 'select', isRequired: true },
      { tenantId, categoryId: tv.id, attributeName: 'screen_size', attributeLabel: 'Screen size', attributeType: 'number', isRequired: true, displayOrder: 1 },
      { tenantId, categoryId: tv.id, attributeName: 'resolution', attributeLabel: 'Resolution', attributeType: 'select', isRequired: true, displayOrder: 2, options: ['HD', 'Full HD', '4K'] },
      { tenantId, categoryId: tv.id, attributeName: 'smart_tv', attributeLabel: 'Smart TV', attributeType: 'checkbox', isRequired: true, displayOrder: 3 },
    ],
  });
  const phone = await prisma.productCategory.create({
    data: { tenantId, name: 'Smartphone', slug: `sp-${shopId}`, path: `sp-${shopId}`, isLeaf: true },
  });
  await prisma.categoryAttribute.create({
    data: { tenantId, categoryId: phone.id, attributeName: 'imeiNumbers', attributeLabel: 'IMEI', attributeType: 'multi_text', isRequired: true },
  });
  // Billed from Uttar Pradesh; the sheet below bills from Delhi under the same PAN.
  const satyam = await prisma.distributor.create({
    data: {
      tenantId, shopId, companyName: 'SATYAM SALES PVT LTD', contactPerson: 'S', phone: '9811111111', gstNumber: '09AAACS1813N1Z8',
      addressLine1: 'B-62, SEC-57, NOIDA', city: 'Noida', state: 'Uttar Pradesh', pincode: '201301',
    },
  });
  const bhasin = await prisma.distributor.create({
    data: {
      tenantId, shopId, companyName: 'BHASIN DISTRIBUTORS', contactPerson: 'B', phone: '9650492499', gstNumber: '09AJIPB8589J1ZK',
      addressLine1: 'R-6/238, RAJ NAGAR', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201002',
    },
  });
  return { tenantId, shopId, userId, tv, phone, satyam, bhasin };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function rows(f: Fixture): PurchaseImportRow[] {
  return [
    // Same PAN as SATYAM, another state's GSTIN, slightly different name.
    {
      rowNumber: 2, invoiceNumber: 'DL-1', invoiceDate: '2026-09-02', distributorName: 'SATYAM SALES (DELHI)',
      distributorGst: '07AAACS1813N1Z2', categoryId: f.tv.id, brand: 'Samsung', modelNumber: 'UA43T5310',
      quantity: 1, rate: 30000, gstAmount: 5400, attributes: { screen_size: '43' },
    },
    // BHASIN by GSTIN, with a new phone and address on the sheet.
    {
      rowNumber: 3, invoiceNumber: 'GST-1', invoiceDate: '2026-09-03', distributorName: 'BHASIN DISTRIBUTORS',
      distributorGst: '09AJIPB8589J1ZK', distributorPhone: '9999900000', distributorAddress: 'NEW ADDRESS, RAJ NAGAR',
      categoryId: f.phone.id, brand: 'Vivo', modelNumber: 'Y11', quantity: 2, rate: 10000, gstAmount: 3600,
      unitImeis: [['860000000000001'], ['860000000000002']],
    },
    {
      rowNumber: 4, invoiceNumber: 'GST-2', invoiceDate: '2026-09-04', distributorName: 'BHASIN DISTRIBUTORS',
      distributorGst: '09AJIPB8589J1ZK', categoryId: f.tv.id, brand: 'LG', modelNumber: '32LM563',
      quantity: 1, rate: 15000, gstAmount: 2700, attributes: { screen_size: '32', resolution: 'HD' },
    },
    // A phone with no IMEIs is still refused.
    {
      rowNumber: 5, invoiceNumber: 'GST-3', invoiceDate: '2026-09-05', distributorName: 'BHASIN DISTRIBUTORS',
      distributorGst: '09AJIPB8589J1ZK', categoryId: f.phone.id, brand: 'Vivo', modelNumber: 'Y21', quantity: 1, rate: 12000,
    },
  ];
}

const preview = (f: Fixture, extra: Record<string, unknown> = {}) =>
  tenantContext.runAs(f.tenantId, () =>
    purchaseImportService.preview({ rows: rows(f), updateDistributors: true, ...extra }, { tenantId: f.tenantId, shopId: f.shopId }),
  );
const commit = (f: Fixture, extra: Record<string, unknown> = {}) =>
  tenantContext.runAs(f.tenantId, () =>
    purchaseImportService.commit(
      { rows: rows(f), updateDistributors: true, fileName: 'sheet.xlsx', ...extra },
      { tenantId: f.tenantId, shopId: f.shopId, userId: f.userId },
    ),
  );
const byNumber = (p: Awaited<ReturnType<typeof preview>>, n: string) => p.invoices.find((i) => i.invoiceNumber === n)!;

describe('P. Purchase import: suppliers, details and invoice-by-invoice import', () => {
  it('P1 offers look-alike suppliers for an unmatched one, and follows the person\'s choice', async () => {
    const f = await setup();
    const first = byNumber(await preview(f), 'DL-1');
    expect(first.distributor.matchedId).toBeNull();
    expect(first.distributor.lookAlikes[0]).toMatchObject({ id: f.satyam.id, name: 'SATYAM SALES PVT LTD' });
    expect(first.distributor.lookAlikes[0].reasons.join(' ')).toMatch(/same PAN/);
    expect(first.errors.join(' ')).toMatch(/Supplier "SATYAM SALES \(DELHI\)" is not on file — link it to "SATYAM SALES PVT LTD", or add it/);

    const sheetKey = first.distributor.sheetKey;
    const linked = byNumber(await preview(f, { distributorChoices: { [sheetKey]: f.satyam.id } }), 'DL-1');
    expect(linked.distributor).toMatchObject({ matchedId: f.satyam.id, matchedBy: 'user', lookAlikes: [] });
    expect(linked.errors).toEqual([]);
    // Now on file, the sheet's other GSTIN shows as a difference to decide on.
    expect(linked.distributor.differences.map((d) => d.field)).toContain('gstNumber');
  });

  it('P1b never creates a supplier: an invoice from one not on file is refused until it is added', async () => {
    const f = await setup();
    const result = await commit(f, { invoiceKeys: [byNumber(await preview(f), 'DL-1').key] });
    expect(result.results).toMatchObject([{ invoiceNumber: 'DL-1', status: 'failed', message: expect.stringMatching(/not on file/) }]);
    expect(await prisma.distributor.count({ where: { tenantId: f.tenantId } })).toBe(2);

    // Added through the distributor form, it is then linked by its id.
    const added = await prisma.distributor.create({
      data: { tenantId: f.tenantId, shopId: f.shopId, companyName: 'SATYAM SALES (DELHI)', contactPerson: 'S', phone: '9811122222', gstNumber: '07AAACS1813N1Z2', addressLine1: 'x', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    });
    const byGst = byNumber(await preview(f), 'DL-1');
    expect([byGst.distributor.matchedId, byGst.errors]).toEqual([added.id, []]);
    const again = await commit(f, { invoiceKeys: [byGst.key] });
    expect(again.results.map((r) => r.status)).toEqual(['created']);
  });

  it('P2 shows where the sheet and the supplier on file disagree, and replaces only what was chosen', async () => {
    const f = await setup();
    const shown = byNumber(await preview(f), 'GST-1').distributor.differences;
    expect(shown.map((d) => [d.field, d.onFile, d.sheet, d.replace])).toEqual([
      ['phone', '9650492499', '9999900000', false],
      ['addressLine1', 'R-6/238, RAJ NAGAR', 'NEW ADDRESS, RAJ NAGAR', false],
    ]);

    const overwrites = { [f.bhasin.id]: ['phone'] };
    expect(byNumber(await preview(f, { distributorOverwrites: overwrites }), 'GST-1').distributor.differences[0].replace).toBe(true);
    await commit(f, { distributorOverwrites: overwrites, invoiceKeys: [byNumber(await preview(f), 'GST-1').key] });
    const after = await prisma.distributor.findUniqueOrThrow({ where: { id: f.bhasin.id } });
    expect([after.phone, after.addressLine1]).toEqual(['9999900000', 'R-6/238, RAJ NAGAR']);
  });

  it('P3 imports chosen invoices one at a time into one import record', async () => {
    const f = await setup();
    const p = await preview(f);
    const gst1 = byNumber(p, 'GST-1');
    const gst2 = byNumber(p, 'GST-2');

    const firstRun = await commit(f, { invoiceKeys: [gst1.key] });
    expect(firstRun.results.map((r) => [r.invoiceNumber, r.status])).toEqual([['GST-1', 'created']]);
    const secondRun = await commit(f, { invoiceKeys: [gst2.key], batchId: firstRun.batchId });
    expect(secondRun.batchId).toBe(firstRun.batchId);

    const batches = await prisma.purchaseImportBatch.findMany({ where: { tenantId: f.tenantId } });
    expect(batches).toHaveLength(1);
    expect([batches[0].invoiceCount, batches[0].unitCount, toNumber(batches[0].netAmount)]).toEqual([2, 3, 20000 + 3600 + 15000 + 2700]);
    const purchases = await prisma.purchase.findMany({ where: { tenantId: f.tenantId, importBatchId: firstRun.batchId! } });
    expect(purchases.map((x) => x.invoiceNumber).sort()).toEqual(['GST-1', 'GST-2']);

    // The rest of the sheet still checks out as before; the imported ones are now "already recorded".
    const again = await preview(f);
    expect(byNumber(again, 'GST-1').duplicateOf).not.toBeNull();
    expect(byNumber(again, 'DL-1').duplicateOf).toBeNull();

    // Each shop keeps its own suppliers: another shop has no record of this one,
    // so the bill recorded here is neither a duplicate there nor importable without adding the supplier.
    const other = await prisma.shop.create({
      data: {
        tenantId: f.tenantId, name: 'Branch Two', code: `B${f.shopId.slice(0, 4)}`, gstNumber: `09BRTW${f.shopId.slice(0, 4).toUpperCase()}1Z5`,
        panNumber: 'AAAAA0000A', addressLine1: 'x', city: 'x', state: 'x', pincode: '201001', phone: '9000000000',
      },
    });
    const elsewhere = await tenantContext.runAs(f.tenantId, () =>
      purchaseImportService.preview({ rows: rows(f) }, { tenantId: f.tenantId, shopId: other.id }),
    );
    const there = byNumber(elsewhere, 'GST-1');
    expect([there.duplicateOf, there.distributor.matchedId]).toEqual([null, null]);
    expect(there.errors.join(' ')).toMatch(/not on file/);
  });

  it('P4 lists required details a product is missing, without blocking it; IMEIs still block', async () => {
    const f = await setup();
    const p = await preview(f);
    const dl = byNumber(p, 'DL-1');
    expect(dl.items[0].missingAttributes).toEqual([{ name: 'resolution', label: 'Resolution' }]);
    expect(dl.errors).toEqual([expect.stringMatching(/^Supplier .* is not on file/)]);
    expect(dl.warnings.join(' ')).toMatch(/A line is missing Resolution/);
    expect(byNumber(p, 'GST-2').items[0].missingAttributes).toEqual([]);
    expect(byNumber(p, 'GST-3').errors.join(' ')).toMatch(/needs an IMEI/);

    // Definitions for the screen: details only — brand and IMEIs are shown elsewhere.
    expect(p.categoryAttributes[f.tv.id].map((a) => a.name)).toEqual(['screen_size', 'resolution', 'smart_tv']);
    expect(p.categoryAttributes[f.phone.id]).toEqual([]);
  });

  it('P5 a line with no product type is listed by its item name, and the category chosen for it is applied', async () => {
    const f = await setup();
    const line: PurchaseImportRow = {
      rowNumber: 9, invoiceNumber: 'GST-9', invoiceDate: '2026-09-06', distributorName: 'BHASIN DISTRIBUTORS',
      distributorGst: '09AJIPB8589J1ZK', itemName: 'HAVELLS BEARD TRIMMER BT2111 BLACK', modelNumber: 'BT2111', brand: 'Havells',
      quantity: 1, rate: 500,
    };
    const run = (categoryMap?: Record<string, string>) =>
      tenantContext.runAs(f.tenantId, () =>
        purchaseImportService.preview({ rows: [line], categoryMap }, { tenantId: f.tenantId, shopId: f.shopId }),
      );
    const before = await run();
    expect(before.unknownCategories).toEqual([{ name: 'HAVELLS BEARD TRIMMER BT2111 BLACK', rows: 1 }]);
    const after = await run({ 'havells beard trimmer bt2111 black': f.tv.id });
    expect([after.unknownCategories, after.invoices[0].items[0].categoryId]).toEqual([[], f.tv.id]);
  });
});

describe('Q. Imports under review (saved drafts)', () => {
  const ctxOf = (f: Fixture) => ({ tenantId: f.tenantId, shopId: f.shopId, userId: f.userId });
  const scoped = <T,>(f: Fixture, fn: () => Promise<T>) => tenantContext.runAs(f.tenantId, fn);

  it('Q1 keeps a sheet from the moment it is read, and lists its invoices as waiting', async () => {
    const f = await setup();
    const draft = await scoped(f, () =>
      purchaseImportDrafts.create(
        { fileName: 'apr.xlsx', sourceFormat: 'purchase_sheet', billed: true, rows: rows(f), skippedRows: [9] },
        ctxOf(f),
      ),
    );
    expect(draft).toMatchObject({ stage: 'identify', status: 'open', fileName: 'apr.xlsx', skippedRows: [9] });
    expect(draft.counts.identify).toBe(4);

    const pending = await scoped(f, () => purchaseImportDrafts.pending(ctxOf(f), [true, false]));
    expect(pending.invoices.map((i) => [i.invoiceNumber, i.status, i.draftId])).toEqual([
      ['DL-1', 'identify', draft.id],
      ['GST-1', 'identify', draft.id],
      ['GST-2', 'identify', draft.id],
      ['GST-3', 'identify', draft.id],
    ]);
    // A row's own wording survives the save, so "same item" lines still group.
    expect((await scoped(f, () => purchaseImportDrafts.load(draft.id, ctxOf(f)))).sourceRows).toHaveLength(4);
  });

  it('Q2 saves rows and answers with each check, imports invoice by invoice, and finishes when nothing is left', async () => {
    const f = await setup();
    const ctx = ctxOf(f);
    const draft = await scoped(f, () =>
      purchaseImportDrafts.create({ fileName: 'apr.xlsx', sourceFormat: 'purchase_sheet', billed: true, rows: rows(f) }, ctx),
    );
    const edited = rows(f).map((r) => (r.invoiceNumber === 'GST-2' ? { ...r, itemName: 'LG 32 TV', attributes: { ...r.attributes, smart_tv: 'true' } } : r));
    const request = { rows: edited, draftId: draft.id, updateDistributors: false, markPaid: { paymentMode: 'upi' as const } };

    // The person checks: the rows and answers are kept, and where each invoice stands.
    let saved = await scoped(f, async () => {
      const preview = await purchaseImportService.preview(request, ctx);
      await purchaseImportDrafts.recordPreview(await purchaseImportDrafts.load(draft.id, ctx), request, preview);
      return purchaseImportDrafts.load(draft.id, ctx);
    });
    expect(saved.stage).toBe('review');
    expect(saved.decisions).toMatchObject({ updateDistributors: false, markPaid: { paymentMode: 'upi' } });
    expect(saved.rows.find((r) => r.invoiceNumber === 'GST-2')?.itemName).toBe('LG 32 TV');
    expect(Object.fromEntries(saved.invoices.map((i) => [i.invoiceNumber, i.status]))).toEqual({
      'DL-1': 'problems', 'GST-1': 'ready', 'GST-2': 'ready', 'GST-3': 'problems',
    });

    // Set one aside: it is never imported, even when asked for.
    saved = await scoped(f, () => purchaseImportDrafts.discardInvoices(draft.id, [saved.invoices.find((i) => i.invoiceNumber === 'DL-1')!.key], true, ctx));
    const keyOf = (n: string) => saved.invoices.find((i) => i.invoiceNumber === n)!.key;
    const importNow = (keys: string[]) =>
      scoped(f, async () => {
        const current = await purchaseImportDrafts.load(draft.id, ctx);
        const body = { ...request, invoiceKeys: keys, batchId: current.batchId ?? undefined };
        const result = await purchaseImportService.commit(body, {
          ...ctx, skipKeys: new Set([...current.discardedKeys, ...Object.keys(current.imported)]),
        });
        await purchaseImportDrafts.recordCommit(current, body, result);
        return result;
      });
    const first = await importNow([keyOf('GST-1'), keyOf('DL-1')]);
    expect(first.results.map((r) => [r.invoiceNumber, r.status])).toEqual([['GST-1', 'created']]);
    const second = await importNow([keyOf('GST-2')]);
    expect(second.batchId).toBe(first.batchId);

    saved = await scoped(f, () => purchaseImportDrafts.load(draft.id, ctx));
    expect(Object.fromEntries(saved.invoices.map((i) => [i.invoiceNumber, i.status]))).toEqual({
      'DL-1': 'discarded', 'GST-1': 'imported', 'GST-2': 'imported', 'GST-3': 'problems',
    });
    expect(Object.keys(saved.imported)).toHaveLength(2);
    const pending = await scoped(f, () => purchaseImportDrafts.pending(ctx, [true, false]));
    expect(pending.invoices.map((i) => i.invoiceNumber)).toEqual(['GST-3']);

    // Setting the last one aside leaves nothing to decide: the import is finished.
    await scoped(f, () => purchaseImportDrafts.discardInvoices(draft.id, [keyOf('GST-3')], true, ctx));
    expect((await scoped(f, () => purchaseImportDrafts.load(draft.id, ctx))).status).toBe('completed');
    expect((await scoped(f, () => purchaseImportDrafts.pending(ctx, [true, false]))).invoices).toEqual([]);
    const purchases = await prisma.purchase.findMany({ where: { tenantId: f.tenantId }, select: { invoiceNumber: true, paymentStatus: true } });
    expect(purchases.map((x) => x.invoiceNumber).sort()).toEqual(['GST-1', 'GST-2']);
  });

  it('Q3 belongs to its shop: opening it elsewhere is refused by name, and discarding drops it from the list', async () => {
    const f = await setup();
    const ctx = ctxOf(f);
    const other = await prisma.shop.create({
      data: {
        tenantId: f.tenantId, name: 'Branch Two', code: `B${f.shopId.slice(0, 4)}`, gstNumber: `09BRTW${f.shopId.slice(0, 4).toUpperCase()}1Z5`,
        panNumber: 'AAAAA0000A', addressLine1: 'x', city: 'x', state: 'x', pincode: '201001', phone: '9000000000',
      },
    });
    const draft = await scoped(f, () =>
      purchaseImportDrafts.create({ fileName: 'apr.xlsx', sourceFormat: 'mapped_columns', billed: true, stage: 'review', rows: rows(f) }, ctx),
    );
    const elsewhere = scoped(f, () => purchaseImportDrafts.load(draft.id, { ...ctx, shopId: other.id }));
    await expect(elsewhere).rejects.toThrow(DraftError);
    await expect(elsewhere).rejects.toThrow(/Test Shop .*Switch to that shop/);
    expect((await scoped(f, () => purchaseImportDrafts.pending({ ...ctx, shopId: other.id }, [true, false]))).invoices).toEqual([]);

    await scoped(f, () => purchaseImportDrafts.discard(draft.id, ctx));
    expect((await scoped(f, () => purchaseImportDrafts.pending(ctx, [true, false]))).invoices).toEqual([]);
    await expect(scoped(f, () => purchaseImportDrafts.load(draft.id, ctx))).rejects.toThrow(/no longer under review/);
  });
});
