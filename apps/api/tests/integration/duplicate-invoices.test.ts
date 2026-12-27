import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PurchaseImportPreview, PurchaseImportResult } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { day, prisma } from '../helpers/fixtures';
import { billed, purchasesWorld, seedPermissions, type World } from '../helpers/purchases-world';

/**
 * An invoice that is on file already, met again: on another sheet, typed in, or by renumbering.
 * It must never be recorded twice or changed, and the answer must carry the recorded one so the
 * person can compare them. All through the real HTTP app, with made-up names and numbers.
 */
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await seedPermissions();
});

afterAll(async () => {
  await app.close();
});

const world = () => purchasesWorld(app);

interface Line {
  no: string;
  date: string;
  supplier: string;
  quantity?: number;
  rate?: number;
}

/** A sheet as the browser reads it, one line per invoice. */
const sheet = (w: World, lines: Line[], extra: Record<string, unknown> = {}) => ({
  billed: true,
  fileName: 'sheet.xlsx',
  sourceFormat: 'purchase_sheet',
  rows: lines.map((line, i) => ({
    rowNumber: i + 2, invoiceNumber: line.no, invoiceDate: line.date, distributorName: line.supplier,
    categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-3', quantity: line.quantity ?? 1, rate: line.rate ?? 700,
  })),
  ...extra,
});

const preview = async (w: World, body: object) => {
  const res = await w.call('POST', '/purchases/import/preview', w.shopA, body);
  expect(res.statusCode).toBe(200);
  return res.json().data as PurchaseImportPreview;
};
const commit = async (w: World, body: object) => {
  const res = await w.call('POST', '/purchases/import', w.shopA, body);
  expect(res.statusCode).toBe(201);
  return res.json().data as PurchaseImportResult;
};
const keep = async (w: World, body: object) =>
  (await w.call('POST', '/purchases/import/drafts', w.shopA, body)).json().data.id as string;
const invoice = (p: PurchaseImportPreview, no: string) => p.invoices.find((i) => i.invoiceNumber === no)!;

const check = async (w: World, query: Record<string, string>, shop = w.shopA) =>
  (await w.call('GET', `/purchases/check-invoice?${new URLSearchParams(query)}`, shop)).json().data;
/** A hand-entered bill of one ₹700 unit. */
const typeIn = (w: World, distributorId: string, invoiceNumber: string, invoiceDate: string) =>
  w.call('POST', '/purchases', w.shopA, { ...billed(w, distributorId, { totalAmount: 700 }, [700]), invoiceNumber, invoiceDate });

/** Everything on file that a second copy of a bill could disturb. */
const books = async (w: World) => ({
  purchases: await prisma.purchase.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
  units: await prisma.product.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
  suppliers: await prisma.distributor.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
});
const billsOnFile = (w: World) => prisma.purchase.count({ where: { tenantId: w.tenantId } });

describe('A. A second sheet that overlaps the first', () => {
  it('A1 flags the recorded invoice, shows where they differ, and changes nothing on file', async () => {
    const w = await world();
    await w.supplier(w.shopA, 'Alpha Traders');
    const first = sheet(w, [{ no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' }]);
    const recorded = (await commit(w, first)).results[0];
    const before = await books(w);

    // The same bill again with other figures, and one that is new.
    const second = sheet(w, [
      { no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders', quantity: 3, rate: 900 },
      { no: 'INV-2', date: '2026-09-03', supplier: 'Alpha Traders' },
    ]);
    const shown = await preview(w, second);
    expect(invoice(shown, 'INV-1').duplicateOf).toMatchObject({
      purchaseId: recorded.purchaseId, invoiceNumber: 'INV-1', invoiceDate: '2026-09-02', supplier: 'Alpha Traders',
      netAmount: 700, unitCount: 1, source: 'excel_import', enteredBy: 'everything', differs: ['total', 'units'],
    });
    expect(invoice(shown, 'INV-2')).toMatchObject({ duplicateOf: null, possibleDuplicate: null, errors: [] });
    expect(shown.summary).toMatchObject({ invoices: 2, ready: 1, duplicates: 1, withErrors: 0 });

    // Asked for by name, it is still refused, and the answer says which bill is in the way.
    const forced = await commit(w, { ...second, invoiceKeys: [invoice(shown, 'INV-1').key] });
    expect(forced).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    expect(forced.results[0]).toMatchObject({
      status: 'skipped', purchaseId: recorded.purchaseId, duplicateOf: { invoiceNumber: 'INV-1', unitCount: 1 },
      message: 'Invoice INV-1 from Alpha Traders is already recorded: dated 02/09/2026, ₹700.00, 1 unit. Nothing was saved, and the recorded invoice was not changed.',
    });
    expect(await books(w)).toEqual(before);

    // The rest of the sheet is not held up by it.
    expect(await commit(w, second)).toMatchObject({ created: 1, skipped: 1, failed: 0 });
    const after = await books(w);
    expect(after.purchases).toHaveLength(2);
    expect(after.purchases.find((p) => p.id === recorded.purchaseId)).toEqual(before.purchases[0]);
    expect(after.units.filter((u) => u.purchaseId === recorded.purchaseId)).toEqual(before.units);
  });

  it('A2 says when nothing differs, and when only the date does', async () => {
    const w = await world();
    await w.supplier(w.shopA, 'Alpha Traders');
    await commit(w, sheet(w, [{ no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' }]));
    const differs = async (date: string, rate = 700) =>
      (await preview(w, sheet(w, [{ no: 'INV-1', date, supplier: 'Alpha Traders', rate }]))).invoices[0].duplicateOf?.differs;
    expect(await differs('2026-09-02')).toEqual([]);
    expect(await differs('2026-09-02', 700.6)).toEqual([]); // under a rupee is rounding
    expect(await differs('2026-09-20')).toEqual(['date']);
  });

  it('A3 marks it recorded in the saved sheet, so it does not wait under review', async () => {
    const w = await world();
    await w.supplier(w.shopA, 'Alpha Traders');
    await commit(w, sheet(w, [{ no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' }]));
    const second = sheet(w, [
      { no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' },
      { no: 'INV-2', date: '2026-09-03', supplier: 'Alpha Traders' },
    ]);
    const draftId = await keep(w, second);
    await preview(w, { ...second, draftId });
    const pending = (await w.call('GET', '/purchases/import/drafts/pending', w.shopA)).json().data;
    expect(pending.invoices.map((i: { invoiceNumber: string }) => i.invoiceNumber)).toEqual(['INV-2']);
    expect(pending.drafts[0].counts).toMatchObject({ recorded: 1, ready: 1 });
  });

  it('A4 warns that an invoice also waits in another uploaded sheet, until one of them is imported', async () => {
    const w = await world();
    await w.supplier(w.shopA, 'Alpha Traders');
    const lines = [{ no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' }];
    const early = sheet(w, lines, { fileName: 'april.xlsx' });
    const earlyDraft = await keep(w, early);
    const late = sheet(w, lines, { fileName: 'may.xlsx' });
    const lateDraft = await keep(w, late);

    const waiting = invoice(await preview(w, { ...late, draftId: lateDraft }), 'INV-1');
    expect(waiting.errors).toEqual([]);
    expect(waiting.warnings).toEqual([expect.stringContaining('Also waiting for review in "april.xlsx"')]);

    await commit(w, { ...early, draftId: earlyDraft });
    const now = invoice(await preview(w, { ...late, draftId: lateDraft }), 'INV-1');
    expect([now.duplicateOf?.invoiceNumber, now.warnings]).toEqual(['INV-1', []]);
    expect((await commit(w, { ...late, draftId: lateDraft })).created).toBe(0);
    expect(await billsOnFile(w)).toBe(1);
  });
});

describe('B. What counts as the same invoice', () => {
  it('B1 looks past capitals, separators and lost zeros, but not past different numbers', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    expect((await typeIn(w, s, 'GST/0045', '2026-09-02')).statusCode).toBe(201);
    const found = async (invoiceNumber: string) =>
      (await check(w, { distributorId: s, invoiceNumber, invoiceDate: '2026-09-02' })).duplicate?.invoiceNumber ?? null;
    for (const same of ['GST/0045', 'gst/0045', ' GST/0045 ', 'GST-0045', 'GST 45', 'gst/45']) expect(await found(same)).toBe('GST/0045');
    for (const other of ['GST/0046', 'GST/450', 'GST/4/5', '45', 'GST/0045/A', '---']) expect(await found(other)).toBeNull();
  });

  it('B2 the same number in another financial year is pointed out, not refused', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    expect((await typeIn(w, s, '12', '2026-03-31')).statusCode).toBe(201);
    const on = (invoiceDate: string) => check(w, { distributorId: s, invoiceNumber: '12', invoiceDate });
    expect(await on('2025-04-01')).toMatchObject({ duplicate: { invoiceNumber: '12' }, possible: null });
    expect(await on('2026-04-01')).toMatchObject({ duplicate: null, possible: { why: 'other_year', invoiceDate: '2026-03-31' } });
    expect((await typeIn(w, s, '12', '2026-04-01')).statusCode).toBe(201);
    // Now there is one in each year, and each year's repeat is refused.
    expect((await typeIn(w, s, '12', '2026-05-01')).statusCode).toBe(409);
    expect((await typeIn(w, s, '12', '2025-06-01')).statusCode).toBe(409);
  });

  it('B3 another supplier\'s bill is pointed out only when the date matches too', async () => {
    const w = await world();
    const [a, b] = [await w.supplier(w.shopA, 'Alpha Traders'), await w.supplier(w.shopA, 'Alfa Traders')];
    await typeIn(w, a, 'INV-7', '2026-09-02');
    const on = (invoiceDate: string) => check(w, { distributorId: b, invoiceNumber: 'inv 7', invoiceDate });
    expect(await on('2026-09-02')).toMatchObject({ duplicate: null, possible: { why: 'other_supplier', supplier: 'Alpha Traders' } });
    expect(await on('2026-09-03')).toEqual({ duplicate: null, possible: null });
    // It may really be another bill, so it can be saved.
    expect((await typeIn(w, b, 'INV-7', '2026-09-02')).statusCode).toBe(201);
  });

  it('B4 another shop\'s bill does not count', async () => {
    const w = await world();
    const [here, there] = [await w.supplier(w.shopA, 'Alpha Traders'), await w.supplier(w.shopB, 'Alpha Traders')];
    await prisma.purchase.create({
      data: { tenantId: w.tenantId, shopId: w.shopB, distributorId: there, invoiceNumber: 'INV-1', invoiceDate: day('2026-09-02'), totalAmount: 700, netAmount: 700 },
    });
    expect(await check(w, { distributorId: here, invoiceNumber: 'INV-1', invoiceDate: '2026-09-02' })).toEqual({ duplicate: null, possible: null });
    expect((await preview(w, sheet(w, [{ no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' }]))).invoices[0].duplicateOf).toBeNull();
    expect((await typeIn(w, here, 'INV-1', '2026-09-02')).statusCode).toBe(201);
  });
});

describe('C. The same bill typed in and imported', () => {
  it('C1 a bill from a sheet cannot be typed in again; the refusal carries the recorded one', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    const recorded = (await commit(w, sheet(w, [{ no: 'INV-0009', date: '2026-09-02', supplier: 'Alpha Traders' }]))).results[0];
    const before = await books(w);
    const refused = await typeIn(w, s, 'inv-9', '2026-09-05');
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      success: false,
      error: expect.stringContaining('Invoice INV-0009 from Alpha Traders is already recorded: dated 02/09/2026'),
      duplicate: { purchaseId: recorded.purchaseId, invoiceNumber: 'INV-0009', netAmount: 700, unitCount: 1, source: 'excel_import' },
    });
    expect(await books(w)).toEqual(before);
    // The bill the Review button opens is there to be read.
    expect((await w.call('GET', `/purchases/${recorded.purchaseId}`, w.shopA)).json().data.products).toHaveLength(1);
  });

  it('C2 a bill typed in is flagged when a sheet brings it', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    const { id } = (await typeIn(w, s, 'INV-9', '2026-09-02')).json().data;
    const body = sheet(w, [{ no: 'INV-9', date: '2026-09-02', supplier: 'ALPHA TRADERS' }]);
    expect((await preview(w, body)).invoices[0].duplicateOf).toMatchObject({ purchaseId: id, source: 'manual', differs: [] });
    expect(await commit(w, body)).toMatchObject({ created: 0, skipped: 1 });
    expect(await billsOnFile(w)).toBe(1);
  });

  it('C3 two people saving the same bill at the same moment record it once', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    const typed = await Promise.all(['INV-1', 'inv-1', 'INV-01', 'INV/1'].map((no) => typeIn(w, s, no, '2026-09-02')));
    expect(typed.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);

    const body = sheet(w, [{ no: 'INV-2', date: '2026-09-02', supplier: 'Alpha Traders' }]);
    const [one, two, byHand] = await Promise.all([commit(w, body), commit(w, body), typeIn(w, s, 'INV-2', '2026-09-02')]);
    expect(one.created + two.created + (byHand.statusCode === 201 ? 1 : 0)).toBe(1);
    expect(await billsOnFile(w)).toBe(2);
    expect(await prisma.product.count({ where: { tenantId: w.tenantId } })).toBe(2);
  });

  it('C4 renumbering a bill cannot turn it into another one on file', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    await typeIn(w, s, 'INV-1', '2026-09-02');
    const { id } = (await typeIn(w, s, 'INV-2', '2026-09-03')).json().data;
    const edit = (body: object) => w.call('PUT', `/purchases/${id}`, w.shopA, body);

    const refused = await edit({ invoiceNumber: 'inv 01' });
    expect([refused.statusCode, refused.json().duplicate.invoiceNumber]).toEqual([409, 'INV-1']);
    expect((await prisma.purchase.findUniqueOrThrow({ where: { id } })).invoiceNumber).toBe('INV-2');
    // Its own number, written another way, is not a clash; neither is an edit of something else.
    expect((await edit({ invoiceNumber: 'INV/002' })).statusCode).toBe(200);
    expect((await edit({ notes: 'checked' })).statusCode).toBe(200);
    expect((await edit({ invoiceNumber: 'INV-3' })).statusCode).toBe(200);

    // Moving a bill into the year of its namesake is caught as well.
    const old = (await typeIn(w, s, 'INV-1', '2026-03-01')).json().data.id;
    expect((await w.call('PUT', `/purchases/${old}`, w.shopA, { invoiceDate: '2026-04-02' })).statusCode).toBe(409);
  });
});

describe('D. A bill that might be on file', () => {
  it('D1 is left out of "import all", and imported when asked for by itself', async () => {
    const w = await world();
    const a = await w.supplier(w.shopA, 'Alpha Traders');
    await w.supplier(w.shopA, 'Beta Traders');
    await typeIn(w, a, 'INV-7', '2026-09-02');
    const body = sheet(w, [
      { no: 'INV-7', date: '2026-09-02', supplier: 'Beta Traders' },
      { no: 'INV-8', date: '2026-09-02', supplier: 'Beta Traders' },
    ]);
    const draftId = await keep(w, body);
    const shown = await preview(w, { ...body, draftId });
    expect(invoice(shown, 'INV-7')).toMatchObject({ duplicateOf: null, errors: [], possibleDuplicate: { why: 'other_supplier', supplier: 'Alpha Traders', differs: [] } });
    expect(shown.summary).toMatchObject({ ready: 1, possibleDuplicates: 1, duplicates: 0 });
    // Under review it reads as something to settle, not as ready.
    const pending = (await w.call('GET', '/purchases/import/drafts/pending', w.shopA)).json().data.invoices;
    expect(pending.map((i: { invoiceNumber: string; status: string; problems: number }) => [i.invoiceNumber, i.status, i.problems]).sort())
      .toEqual([['INV-7', 'problems', 1], ['INV-8', 'ready', 0]]);

    const all = await commit(w, body);
    expect(all.results.map((r) => [r.invoiceNumber, r.status])).toEqual([['INV-7', 'failed'], ['INV-8', 'created']]);
    expect(all.results[0].message).toContain('may be a bill already on file (INV-7 from Alpha Traders, 02/09/2026)');
    expect(await commit(w, { ...body, invoiceKeys: [invoice(shown, 'INV-7').key] })).toMatchObject({ created: 1 });
  });

  it('D2 is pointed out even while its supplier is not on file', async () => {
    const w = await world();
    await typeIn(w, await w.supplier(w.shopA, 'Alpha Traders'), 'INV-7', '2026-09-02');
    const shown = (await preview(w, sheet(w, [{ no: 'INV-7', date: '2026-09-02', supplier: 'Zenith Agencies' }]))).invoices[0];
    expect(shown.possibleDuplicate?.supplier).toBe('Alpha Traders');
    expect(shown.errors).toEqual([expect.stringContaining('not on file')]);
  });
});

describe('E. The same bill twice in one sheet', () => {
  it('E1 imports neither until one is discarded', async () => {
    const w = await world();
    await w.supplier(w.shopA, 'Alpha Traders');
    const body = sheet(w, [
      { no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' },
      { no: 'inv/01', date: '2026-09-04', supplier: 'Alpha Traders' },
      { no: 'INV-1', date: '2026-03-02', supplier: 'Alpha Traders' }, // last financial year's
    ]);
    const draftId = await keep(w, body);
    const shown = await preview(w, { ...body, draftId });
    const at = (p: PurchaseImportPreview, date: string) => p.invoices.find((i) => i.invoiceDate === date)!;
    expect(at(shown, '2026-09-02').errors).toEqual([expect.stringContaining('also as inv/01 dated 04/09/2026 (row 3)')]);
    expect(at(shown, '2026-09-04').errors).toHaveLength(1);
    expect(at(shown, '2026-03-02').errors).toEqual([]);

    await w.call('POST', `/purchases/import/drafts/${draftId}/discard-invoices`, w.shopA, { keys: [at(shown, '2026-09-04').key], discard: true });
    expect(at(await preview(w, { ...body, draftId }), '2026-09-02').errors).toEqual([]);
    expect((await commit(w, { ...body, draftId })).created).toBeGreaterThan(0);
    expect(await prisma.purchase.count({ where: { tenantId: w.tenantId, invoiceDate: day('2026-09-02') } })).toBe(1);
    expect(await prisma.purchase.count({ where: { tenantId: w.tenantId, invoiceDate: day('2026-09-04') } })).toBe(0);
  });

  it('E2 sees one supplier behind two names once they are linked', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    const body = sheet(w, [
      { no: 'INV-1', date: '2026-09-02', supplier: 'Alpha Traders' },
      { no: 'INV-1', date: '2026-09-02', supplier: 'A.T. Agencies' },
    ]);
    const linked = await preview(w, { ...body, distributorChoices: { 'a t agencies|': s } });
    expect(linked.invoices.map((i) => i.errors.length)).toEqual([1, 1]);
  });
});

describe('F. Goods bought without a bill', () => {
  it('F1 the shop\'s own numbering passes over numbers an imported sheet has used', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Carpenter Works');
    await commit(w, sheet(w, [
      { no: 'FAN1', date: '2026-09-02', supplier: 'Carpenter Works' },
      { no: 'fan2', date: '2026-09-02', supplier: 'Carpenter Works' },
    ], { billed: false, sourceFormat: 'unbilled_sheet' }));
    await w.call('PUT', '/purchases/unbilled-series', w.shopA, { categoryId: w.category, prefix: 'FAN', startNumber: 1 });
    const record = async () => (await w.call('POST', '/purchases/unbilled', w.shopA, {
      distributorId: s, seriesCategoryId: w.category, invoiceDate: '2026-09-10',
      items: [{ categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-7', purchasePrice: 400 }],
    })).json().data.invoiceNumber;
    expect([await record(), await record()]).toEqual(['FAN3', 'FAN4']);
  });

  it('F2 a number of the shop\'s own book under another supplier is pointed out whatever the date', async () => {
    const w = await world();
    await w.supplier(w.shopA, 'Carpenter Works');
    await w.supplier(w.shopA, 'Steel Works');
    const unbilled = { billed: false, sourceFormat: 'unbilled_sheet' };
    await commit(w, sheet(w, [{ no: 'FAN1', date: '2026-09-02', supplier: 'Carpenter Works' }], unbilled));
    const again = (await preview(w, sheet(w, [{ no: 'FAN1', date: '2026-09-20', supplier: 'Steel Works' }], unbilled))).invoices[0];
    expect(again.possibleDuplicate).toMatchObject({ why: 'other_supplier', supplier: 'Carpenter Works', differs: ['date'] });
  });
});
