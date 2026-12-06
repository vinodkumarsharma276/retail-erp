import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../../src/config/tenant-context.js';
import { config } from '../../src/config/index.js';
import { itemClassifier, itemNameKey } from '../../src/modules/purchases/item-classifier.js';
import { createInstallmentSale, prisma } from '../helpers/fixtures';

// The model is stubbed. By default it files every name it is asked about under
// "Hair Dryer"; a test can give a name its own reply through `replies`.
const asked: string[][] = [];
type Reply = { category_path: string | null; brand?: string; model_number?: string; confidence?: number };
const replies = new Map<string, Reply>();
vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async (request: { messages: Array<{ content: string }> }) => {
          const names = request.messages[1].content.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, '').replace(/\s+\[HSN.*$/, ''));
          asked.push(names);
          const items = names.map((name, index) => {
            const reply = replies.get(name);
            return {
              index,
              category_path: reply ? reply.category_path : 'Hair Dryer',
              new_category: null,
              brand: reply?.brand ?? 'Havells',
              model_number: reply?.model_number ?? 'HD1835',
              color: null, attributes: [], is_demo_unit: false,
              confidence: reply?.confidence ?? 0.95,
              note: null,
            };
          });
          return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
        },
      },
    };
  },
}));

// The paid web search is stubbed too, so a test can count it and make it fail.
const searched: string[] = [];
let webSearch: (rawName: string) => Promise<{ categoryPath: string | null; productType: string | null; family: string | null; note: string | null }> =
  async () => ({ categoryPath: null, productType: null, family: null, note: null });
vi.mock('../../src/modules/ocr/providers/openai-vision.provider.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  identifyProductByWebSearch: async (args: { rawName: string }) => {
    searched.push(args.rawName);
    return webSearch(args.rawName);
  },
}));

describe('C. Item classifier: stored answers', () => {
  const realKey = config.statements.openAiApiKey;
  beforeEach(() => {
    asked.length = 0;
    (config.statements as { openAiApiKey: string }).openAiApiKey = 'sk-test';
  });
  afterEach(() => {
    (config.statements as { openAiApiKey: string }).openAiApiKey = realKey;
  });

  it('C1 works a name out again when its stored category was switched off; a person\'s choice is kept but flagged', async () => {
    const { tenantId, shopId } = await createInstallmentSale({ emis: [{ due: '2026-09-01', amount: 1000 }] });
    const old = await prisma.productCategory.create({
      data: { tenantId, name: 'Small Appliances', slug: `sa-${shopId}`, path: `sa-${shopId}`, isLeaf: false, isActive: false },
    });
    const dryer = await prisma.productCategory.create({
      data: { tenantId, name: 'Hair Dryer', slug: `hd-${shopId}`, path: `hd-${shopId}`, isLeaf: true },
    });
    const machine = 'HAIR DRYER 1000W HD1835 PASTEL BLUE';
    const person = 'HAVELLS BEARD TRIMMER BT2111 BLACK';
    for (const [rawName, decidedBy] of [[machine, 'ai'], [person, 'user']] as const) {
      await prisma.importItemClassification.create({
        data: { tenantId, nameKey: itemNameKey(rawName), rawName, categoryId: old.id, brand: '', modelNumber: rawName, confidence: 0.5, decidedBy },
      });
    }

    const result = await tenantContext.runAs(tenantId, () => itemClassifier.classify({ names: [machine, person] }, { tenantId }));
    const by = (name: string) => result.classifications.find((c) => c.rawName === name)!;

    expect(asked).toEqual([[machine]]);
    expect(by(machine)).toMatchObject({ categoryId: dryer.id, brand: 'Havells', modelNumber: 'HD1835' });
    expect(by(person)).toMatchObject({ categoryId: null, decidedBy: 'user', note: expect.stringMatching(/switched off/) });
    // The new answer replaces the stale one, so the next import has it straight away.
    const stored = await prisma.importItemClassification.findFirstOrThrow({ where: { tenantId, nameKey: itemNameKey(machine) } });
    expect(stored.categoryId).toBe(dryer.id);
  });
});

/**
 * A sheet saved under "Under review" and opened again days later should come
 * back from what was stored, not from the model. On a real eight-month register
 * 90 of 755 names were going back to the model each time it was opened, most
 * with a web search, the slow and expensive kind. Two causes:
 *
 *   - A name nobody could place was never saved, so it was asked about anew on
 *     every open (R3–R5).
 *   - Nothing at all was saved until a run had finished every web search. A run
 *     with dozens of them takes minutes, and one cut short lost everything it
 *     had paid for, so the next open did it all again (R6, R7).
 *
 * R1 and R2 pin what already worked: an answer the HSN contradicts gets one
 * second look, and its outcome is kept.
 */
describe('R. Opening a saved sheet again does not pay twice', () => {
  const realKey = config.statements.openAiApiKey;
  beforeEach(() => {
    asked.length = 0;
    searched.length = 0;
    replies.clear();
    webSearch = async () => ({ categoryPath: null, productType: null, family: null, note: null });
    (config.statements as { openAiApiKey: string }).openAiApiKey = 'sk-test';
  });
  afterEach(() => {
    (config.statements as { openAiApiKey: string }).openAiApiKey = realKey;
  });

  /** A tenant holding a refrigerator family that owns HSN 8418, and a home theatre. */
  async function shop() {
    const { tenantId, shopId } = await createInstallmentSale({ emis: [{ due: '2026-09-01', amount: 1000 }] });
    await prisma.productCategory.create({
      data: { tenantId, name: 'Refrigerator', slug: `ref-${shopId}`, path: `ref-${shopId}`, isLeaf: true, hsnCode: '8418' },
    });
    const theatre = await prisma.productCategory.create({
      data: { tenantId, name: 'Home Theatre', slug: `ht-${shopId}`, path: `ht-${shopId}`, isLeaf: true, hsnCode: '8518' },
    });
    return { tenantId, shopId, theatre };
  }

  const classify = (tenantId: string, names: string[], hsnCodes?: Record<string, string>) =>
    tenantContext.runAs(tenantId, () => itemClassifier.classify({ names, hsnCodes }, { tenantId }));

  // "HT DF" read as a home theatre, on a bill that says 8418: a hard-top deep freezer.
  const freezer = 'HAIER HFC-500 DPW5 HT DF';
  const bill = { [freezer]: '84181090' };

  it('R1 keeps the flagged answer when the web cannot settle what the HSN contradicts', async () => {
    const { tenantId, theatre } = await shop();
    replies.set(freezer, { category_path: 'Home Theatre', brand: 'Haier', model_number: 'HFC-500' });

    const first = await classify(tenantId, [freezer], bill);
    expect(asked).toEqual([[freezer]]);
    expect(searched).toEqual([freezer]);
    expect(first.classifications[0]).toMatchObject({ categoryId: theatre.id, confidence: 0.5 });
    expect(first.classifications[0].hsnMismatch).toMatch(/8418/);

    asked.length = 0;
    searched.length = 0;
    const again = await classify(tenantId, [freezer], bill);
    // Nothing paid for the second time, and it is still flagged for a person.
    expect(asked).toEqual([]);
    expect(searched).toEqual([]);
    expect(again.fromCache).toBe(1);
    expect(again.classifications[0]).toMatchObject({ categoryId: theatre.id, decidedBy: 'cache' });
    expect(again.classifications[0].hsnMismatch).toMatch(/8418/);
  });

  it('R2 keeps it too when the web search itself fails', async () => {
    const { tenantId } = await shop();
    replies.set(freezer, { category_path: 'Home Theatre' });
    webSearch = async () => {
      throw new Error('search unavailable');
    };

    await classify(tenantId, [freezer], bill);
    expect(searched).toEqual([freezer]);

    asked.length = 0;
    searched.length = 0;
    await classify(tenantId, [freezer], bill);
    expect(asked).toEqual([]);
    expect(searched).toEqual([]);
  });

  it('R3 does not ask again about a name nobody could place', async () => {
    const { tenantId } = await shop();
    const tape = 'BOPP SELF ADHESIVE TAPE';
    replies.set(tape, { category_path: null, brand: '', model_number: '' });

    const first = await classify(tenantId, [tape]);
    expect(asked).toEqual([[tape]]);
    expect(searched).toEqual([tape]);
    expect(first.classifications[0].categoryId).toBeNull();

    asked.length = 0;
    searched.length = 0;
    const again = await classify(tenantId, [tape]);
    expect(asked).toEqual([]);
    expect(searched).toEqual([]);
    expect(again.classifications[0].categoryId).toBeNull();
  });

  it('R4 asks again once the category list has changed, since a new type may be what it is', async () => {
    const { tenantId, shopId } = await shop();
    const tape = 'BOPP SELF ADHESIVE TAPE';
    replies.set(tape, { category_path: null });
    await classify(tenantId, [tape]);

    // Dated plainly after the stored answer, whichever clock wrote that.
    await prisma.productCategory.create({
      data: {
        tenantId, name: 'Packaging', slug: `pack-${shopId}`, path: `pack-${shopId}`, isLeaf: true,
        updatedAt: new Date('2100-01-01T00:00:00Z'),
      },
    });
    asked.length = 0;
    await classify(tenantId, [tape]);
    expect(asked).toEqual([[tape]]);
  });

  it('R5 never stores a failed request as "nobody could place it"', async () => {
    const { tenantId } = await shop();
    const name = 'SOME NEW ITEM 123';
    // No key: the model is never reached, so this is not an answer.
    (config.statements as { openAiApiKey: string }).openAiApiKey = '';
    const first = await classify(tenantId, [name]);
    expect(first.classifications[0].categoryId).toBeNull();
    expect(
      await prisma.importItemClassification.count({ where: { tenantId, nameKey: itemNameKey(name) } }),
    ).toBe(0);

    // With a key again, it is asked about as if for the first time.
    (config.statements as { openAiApiKey: string }).openAiApiKey = 'sk-test';
    replies.set(name, { category_path: 'Refrigerator' });
    await classify(tenantId, [name]);
    expect(asked).toEqual([[name]]);
  });

  /** The stored answer for a name, once it has been written. */
  const storedFor = (tenantId: string, name: string) =>
    prisma.importItemClassification.findFirst({ where: { tenantId, nameKey: itemNameKey(name) } });

  it('R6 saves the model’s answers before the slow web searches start', async () => {
    const { tenantId } = await shop();
    const fridge = 'LG GL-B201 190 L SINGLE DOOR';
    replies.set(fridge, { category_path: 'Refrigerator' });
    replies.set(freezer, { category_path: 'Home Theatre' });

    // While the freezer's web search is still going, the fridge must already
    // be safe: a run cut short here should not have to pay for it again.
    let fridgeSavedDuringSearch = false;
    webSearch = async () => {
      fridgeSavedDuringSearch = (await storedFor(tenantId, fridge)) !== null;
      return { categoryPath: null, productType: null, family: null, note: null };
    };

    await classify(tenantId, [fridge, freezer], bill);
    expect(searched).toEqual([freezer]);
    expect(fridgeSavedDuringSearch).toBe(true);
  });

  it('R7 saves each web search as it lands, not when the last one finishes', async () => {
    const { tenantId } = await shop();
    const other = 'HAIER HFC-320 DPW5 HT DF';
    replies.set(freezer, { category_path: 'Home Theatre' });
    replies.set(other, { category_path: 'Home Theatre' });
    const bills = { [freezer]: '84181090', [other]: '84181090' };

    // The second search waits to see the first one's outcome (its capped
    // confidence) reach the database before it finishes itself.
    let firstSavedWhileSecondRan = false;
    webSearch = async (rawName) => {
      if (rawName === other) {
        for (let attempt = 0; attempt < 30 && !firstSavedWhileSecondRan; attempt += 1) {
          const row = await storedFor(tenantId, freezer);
          if (row && Number(row.confidence) <= 0.5) firstSavedWhileSecondRan = true;
          else await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      return { categoryPath: null, productType: null, family: null, note: null };
    };

    await classify(tenantId, [freezer, other], bills);
    expect(searched.sort()).toEqual([freezer, other].sort());
    expect(firstSavedWhileSecondRan).toBe(true);
  });

  it('R8 shows a saved sheet from stored answers at once, and lists what is still to ask', async () => {
    const { tenantId, theatre } = await shop();
    const fridge = 'LG GL-B201 190 L SINGLE DOOR';
    const fresh = 'BRAND NEW ITEM X1';
    replies.set(fridge, { category_path: 'Refrigerator' });
    await classify(tenantId, [fridge]);
    // A stored answer the bill's HSN contradicts, never given its second look.
    await prisma.importItemClassification.create({
      data: { tenantId, nameKey: itemNameKey(freezer), rawName: freezer, categoryId: theatre.id, brand: 'Haier', modelNumber: 'HFC-500', confidence: 0.95, decidedBy: 'ai' },
    });
    asked.length = 0;
    searched.length = 0;

    const quick = await tenantContext.runAs(tenantId, () =>
      itemClassifier.classify({ names: [fridge, freezer, fresh], hsnCodes: bill, cacheOnly: true }, { tenantId }),
    );
    expect(asked).toEqual([]);
    expect(searched).toEqual([]);
    const by = (name: string) => quick.classifications.find((c) => c.rawName === name)!;
    expect(by(fridge).decidedBy).toBe('cache');
    // Shown as it stands for now, and named as still to ask about.
    expect(by(freezer).categoryId).toBe(theatre.id);
    expect(by(fresh).categoryId).toBeNull();
    expect([...(quick.stillToAsk ?? [])].sort()).toEqual([itemNameKey(freezer), itemNameKey(fresh)].sort());
    // Nothing was written for the name not yet asked about.
    expect(await prisma.importItemClassification.count({ where: { tenantId, nameKey: itemNameKey(fresh) } })).toBe(0);
  });
});
