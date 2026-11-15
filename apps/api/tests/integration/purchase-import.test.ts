import { describe, expect, it } from 'vitest';
import type { PurchaseImportRow } from '@retailerp/shared-types';
import { tenantContext } from '../../src/config/tenant-context.js';
import { purchaseImportService } from '../../src/modules/purchases/purchases.import.js';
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
      tenantId, companyName: 'SATYAM SALES PVT LTD', contactPerson: 'S', phone: '9811111111', gstNumber: '09AAACS1813N1Z8',
      addressLine1: 'B-62, SEC-57, NOIDA', city: 'Noida', state: 'Uttar Pradesh', pincode: '201301',
    },
  });
  const bhasin = await prisma.distributor.create({
    data: {
      tenantId, companyName: 'BHASIN DISTRIBUTORS', contactPerson: 'B', phone: '9650492499', gstNumber: '09AJIPB8589J1ZK',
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
    expect(first.warnings.join(' ')).toMatch(/unless it is "SATYAM SALES PVT LTD"/);

    const sheetKey = first.distributor.sheetKey;
    const linked = byNumber(await preview(f, { distributorChoices: { [sheetKey]: f.satyam.id } }), 'DL-1');
    expect(linked.distributor).toMatchObject({ matchedId: f.satyam.id, matchedBy: 'user', lookAlikes: [] });
    // Now on file, the sheet's other GSTIN shows as a difference to decide on.
    expect(linked.distributor.differences.map((d) => d.field)).toContain('gstNumber');

    const forced = byNumber(await preview(f, { distributorChoices: { [sheetKey]: 'new' } }), 'DL-1');
    expect(forced.distributor).toMatchObject({ matchedId: null, forcedNew: true, lookAlikes: [] });

    // A GSTIN on file is the same registration: "new" cannot split it.
    const gstKey = byNumber(await preview(f), 'GST-1').distributor.sheetKey;
    const gst = byNumber(await preview(f, { distributorChoices: { [gstKey]: 'new' } }), 'GST-1');
    expect(gst.distributor).toMatchObject({ matchedId: f.bhasin.id, matchedBy: 'gst', forcedNew: false });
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
  });

  it('P4 lists required details a product is missing, without blocking it; IMEIs still block', async () => {
    const f = await setup();
    const p = await preview(f);
    const dl = byNumber(p, 'DL-1');
    expect(dl.items[0].missingAttributes).toEqual([{ name: 'resolution', label: 'Resolution' }]);
    expect(dl.errors).toEqual([]);
    expect(dl.warnings.join(' ')).toMatch(/A line is missing Resolution/);
    expect(byNumber(p, 'GST-2').items[0].missingAttributes).toEqual([]);
    expect(byNumber(p, 'GST-3').errors.join(' ')).toMatch(/needs an IMEI/);

    // Definitions for the screen: details only — brand and IMEIs are shown elsewhere.
    expect(p.categoryAttributes[f.tv.id].map((a) => a.name)).toEqual(['screen_size', 'resolution', 'smart_tv']);
    expect(p.categoryAttributes[f.phone.id]).toEqual([]);
  });
});
