import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../../src/config/tenant-context.js';
import { config } from '../../src/config/index.js';
import { itemClassifier, itemNameKey } from '../../src/modules/purchases/item-classifier.js';
import { createInstallmentSale, prisma } from '../helpers/fixtures';

// The model is stubbed: it files every name it is asked about under "Hair Dryer".
const asked: string[][] = [];
vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async (request: { messages: Array<{ content: string }> }) => {
          const names = request.messages[1].content.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, '').replace(/\s+\[HSN.*$/, ''));
          asked.push(names);
          const items = names.map((_, index) => ({
            index, category_path: 'Hair Dryer', new_category: null, brand: 'Havells', model_number: 'HD1835',
            color: null, attributes: [], is_demo_unit: false, confidence: 0.95, note: null,
          }));
          return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
        },
      },
    };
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
