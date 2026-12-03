import { describe, expect, it } from 'vitest';
import {
  DecisionIndex,
  brandFor,
  matchRule,
  outranksTheModel,
  signatureOf,
  type PastDecision,
} from '../../src/modules/purchases/similar-items.js';

const rule = (a: string, b: string) => matchRule(signatureOf(a), signatureOf(b))?.rule ?? null;

const decision = (rawName: string, categoryId: string, over: Partial<PastDecision> = {}): PastDecision => ({
  nameKey: rawName.toLowerCase(),
  rawName,
  categoryId,
  brand: null,
  byUser: false,
  decidedAt: Date.parse('2026-06-01T00:00:00.000Z'),
  ...over,
});

/** S — Reading a name: words say what a thing is, codes say which one. */
describe('S. Reading an item name', () => {
  it('S1 splits a name into words and model codes', () => {
    expect(signatureOf('HAIER HFC-500 DPW5 HT DF')).toEqual({
      words: ['haier', 'hfc', 'ht', 'df'],
      codes: ['500', 'dpw5'],
    });
  });

  it('S2 keeps single letters, because W/M and A/C are what the thing is', () => {
    expect(signatureOf('LG W/M- T80KMMB3Z').words).toEqual(['lg', 'w', 'm']);
    expect(signatureOf('VOLTAS A/C 1.5T').words).toEqual(['voltas', 'a', 'c']);
  });

  it('S3 says the same word once', () => {
    expect(signatureOf('LG LED LG LED 32X').words).toEqual(['lg', 'led']);
  });
});

/** T — Which names are the same kind of thing. */
describe('T. Matching two names', () => {
  it('T1 the same words with a different model code is the strongest match', () => {
    expect(rule('LG LED 32LR573B6LA', 'LG LED 32LR573B6LB')).toBe('same-words');
    expect(rule('HAIER HFC-500 DPW5 HT DF', 'HAIER HFC-400 DPW5 HT DF')).toBe('same-words');
    expect(rule('SAM LED-UA 32H4680FUXXL', 'SAM LED-UA 43H5100')).toBe('same-words');
  });

  it('T2 most of the words shared is a match', () => {
    expect(rule('USHA Mod:-SM BANDHAN COMPOSITE', 'USHA Mod:-SM BANDHAN DLX')).toBe('most-words');
  });

  it('T3 the same make and product type, in either order, is a match', () => {
    expect(rule('ALMIRAH TRIVENI GT3-PF', 'TRIVENI ALMIRAH UGM-WF')).toBe('same-start');
  });

  it('T4 model codes from one family are a match when a word agrees too', () => {
    expect(rule('LG REF GLB201ASPZ', 'LG GLB221ASPY')).toBe('same-code-family');
  });

  it('T5 two appliances of the same make are NOT a match', () => {
    expect(rule('LG LED 32LR573B6LA', 'LG W/M- T80KMMB3Z')).toBeNull();
    expect(rule('LG REF GLB201ASPZ', 'LG LED 32LR573B6LA')).toBeNull();
  });

  it('T6 a name that is only a make and a code matches nothing', () => {
    expect(rule('LG 123456', 'LG 654321')).toBeNull();
  });

  it('T7 different makes are NOT a match', () => {
    expect(rule('SAM LED-UA 32H4680FUXXL', 'LG LED 32LR573B6LA')).toBeNull();
  });
});

/** U — Choosing which earlier decision to offer. */
describe('U. The nearest earlier decision', () => {
  it('U1 finds the sibling and nothing else', () => {
    const index = new DecisionIndex([
      decision('LG W/M- T80KMMB3Z', 'washing-machine'),
      decision('LG LED 32LR573B6LA', 'led-tv'),
      decision('HAIER HFC-500 DPW5 HT DF', 'deep-freezer'),
    ]);
    expect(index.nearest('LG LED 32LR573B6LB', 'lg led 32lr573b6lb')?.decision.categoryId).toBe('led-tv');
    expect(index.nearest('HAIER HFC-400 DPW5 HT DF', 'haier hfc-400 dpw5 ht df')?.decision.categoryId).toBe('deep-freezer');
  });

  it('U2 offers nothing when no earlier name is close', () => {
    const index = new DecisionIndex([decision('LG LED 32LR573B6LA', 'led-tv')]);
    expect(index.nearest('TRIVENI ALMIRAH UGM-WF', 'triveni almirah ugm-wf')).toBeNull();
  });

  it('U3 never offers back the answer already stored for this very name', () => {
    const index = new DecisionIndex([decision('LG LED 32LR573B6LA', 'led-tv')]);
    expect(index.nearest('LG LED 32LR573B6LA', 'lg led 32lr573b6la')).toBeNull();
  });

  it('U4 prefers what a person chose over what the model answered', () => {
    const index = new DecisionIndex([
      decision('LG LED 32LR573B6LA', 'model-picked'),
      decision('LG LED 32LR573B6LC', 'person-picked', { byUser: true }),
    ]);
    const match = index.nearest('LG LED 32LR573B6LB', 'lg led 32lr573b6lb');
    expect(match?.decision.categoryId).toBe('person-picked');
    expect(outranksTheModel(match!)).toBe(true);
  });

  it('U5 prefers the stronger rule over a person\'s weaker match', () => {
    const index = new DecisionIndex([
      decision('USHA SM BANDHAN', 'weaker', { byUser: true }),
      decision('USHA SM BANDHAN COMPOSITE DLX', 'stronger'),
    ]);
    // The second shares every word with the name; the first only most of them.
    const match = index.nearest('USHA SM BANDHAN COMPOSITE DLX 2', 'usha sm bandhan composite dlx 2');
    expect(match?.rule).toBe('same-words');
    expect(match?.decision.categoryId).toBe('stronger');
  });

  it('U6 only the very same words, chosen by a person, may argue with the model', () => {
    const index = new DecisionIndex([decision('ALMIRAH TRIVENI GT3-PF', 'almirah', { byUser: true })]);
    const match = index.nearest('TRIVENI ALMIRAH UGM-WF', 'triveni almirah ugm-wf');
    expect(match?.rule).toBe('same-start');
    expect(outranksTheModel(match!)).toBe(false);
  });

  it('U7 takes the more recent of two equal matches', () => {
    const index = new DecisionIndex([
      decision('LG LED 32LR573B6LA', 'older', { decidedAt: Date.parse('2026-01-01') }),
      decision('LG LED 32LR573B6LC', 'newer', { decidedAt: Date.parse('2026-11-01') }),
    ]);
    expect(index.nearest('LG LED 32LR573B6LB', 'lg led 32lr573b6lb')?.decision.categoryId).toBe('newer');
  });
});

/** V — What else travels with the category. */
describe('V. The brand that comes with it', () => {
  const match = (brand: string | null, rule: 'same-words' | 'same-start' = 'same-words') => ({
    decision: decision('HAIER HFC-500 DPW5 HT DF', 'deep-freezer', { brand }),
    rule,
    shared: ['haier'],
  });

  it('V1 carries the brand when the new name says it too', () => {
    expect(brandFor('HAIER HFC-400 DPW5 HT DF', match('Haier', 'same-start'))).toBe('Haier');
  });

  it('V2 on a weaker match, leaves the brand blank when the name never says it', () => {
    expect(brandFor('HFC-400 DPW5 HT DF', match('Haier', 'same-start'))).toBe('');
  });

  it('V3 carries the shop\'s own shorthand when every word is the same — "SAM REF-…" is Samsung twice', () => {
    expect(brandFor('SAM REF-RR20C1899ZZ/HL', match('Samsung'))).toBe('Samsung');
  });

  it('V4 has nothing to carry when the earlier decision had no brand', () => {
    expect(brandFor('HAIER HFC-400 DPW5 HT DF', match(null))).toBe('');
  });
});
