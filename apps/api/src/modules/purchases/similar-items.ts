/**
 * Reusing a decision already made about a nearly identical item name.
 *
 * A shop's sheet names the same product family over and over, differing only
 * in the model code: "LG LED 32LR573B6LA" one month, "LG LED 32LR573B6LB" the
 * next. The stored table is keyed on the whole name, so the second spelling
 * is a name never seen before — it goes to the model, and when the model is
 * unavailable (no key, no credit, a failed request) it arrives with no
 * category at all, although the answer was settled weeks ago.
 *
 * This looks for the nearest name already decided and offers its category as
 * the default. Nothing here is stored: it is a suggestion on the identify
 * screen, which becomes a real decision only when the person keeps it.
 *
 * How a name is read: it is split on everything that is not a letter or a
 * digit, and each piece is either a WORD (letters only — the brand and what
 * the thing is: `lg`, `led`, `ref`, `df`) or a CODE (anything with a digit —
 * the model, which is exactly what differs between siblings). Words decide
 * whether two names are the same kind of thing; codes only ever confirm it.
 */

/** A past decision worth reusing: one with a category on it. */
export interface PastDecision {
  nameKey: string;
  rawName: string;
  categoryId: string;
  brand: string | null;
  /** True when a person chose this, rather than the model. */
  byUser: boolean;
  /** Milliseconds, for preferring the more recent of two equal matches. */
  decidedAt: number;
}

/** Which rule tied the two names together, strongest first. */
export type MatchRule = 'same-words' | 'most-words' | 'same-start' | 'same-code-family';

export interface NearMatch {
  decision: PastDecision;
  rule: MatchRule;
  /** The words both names carry, for explaining the match. */
  shared: string[];
}

export interface NameSignature {
  words: string[];
  codes: string[];
}

const STRENGTH: Record<MatchRule, number> = {
  'same-words': 4,
  'most-words': 3,
  'same-start': 2,
  'same-code-family': 1,
};

/** Dice coefficient on two word sets: 1 when identical, 0 when nothing shared. */
const DICE_FLOOR = 0.75;
/**
 * Before two model codes count as one family they must start the same way:
 * four characters of which three are letters. "GLB201ASPZ" and "GLB221ASPY"
 * share "glb2" and are both LG bottom-mount refrigerators; "32LR573B6LA" and
 * "32LR600B" share only two letters and are left to the word rules.
 */
const CODE_PREFIX_LETTERS = 3;
const CODE_PREFIX_LENGTH = 4;

/**
 * Split a name into its words and its model codes.
 *
 * Single letters are kept as words: a shop writes "W/M" for a washing machine
 * and "A/C" for an air conditioner, and dropping those would leave two
 * different appliances looking identical.
 */
export function signatureOf(name: string): NameSignature {
  const words: string[] = [];
  const codes: string[] = [];
  for (const piece of String(name ?? '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (!piece) continue;
    if (/\d/.test(piece)) codes.push(piece);
    else words.push(piece);
  }
  return { words: [...new Set(words)], codes: [...new Set(codes)] };
}

function dice(a: string[], b: string[], sharedCount: number): number {
  return a.length + b.length === 0 ? 0 : (2 * sharedCount) / (a.length + b.length);
}

/** The letters two codes start with in common, e.g. "hfc500"/"hfc400" → "hfc". */
function commonPrefix(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return a.slice(0, i);
}

function sameCodeFamily(a: NameSignature, b: NameSignature): boolean {
  for (const left of a.codes) {
    for (const right of b.codes) {
      const prefix = commonPrefix(left, right);
      if (prefix.length < CODE_PREFIX_LENGTH) continue;
      if (prefix.replace(/[^a-z]/g, '').length < CODE_PREFIX_LETTERS) continue;
      return true;
    }
  }
  return false;
}

/**
 * Which rule, if any, makes these two names the same kind of thing.
 *
 * The rules go from "the same words in a different order" down to "a model
 * code from the same family", and the caller treats only the first as strong
 * enough to argue with the model.
 */
export function matchRule(a: NameSignature, b: NameSignature): { rule: MatchRule; shared: string[] } | null {
  const bWords = new Set(b.words);
  const shared = a.words.filter((word) => bWords.has(word));

  if (a.words.length >= 2 && a.words.length === b.words.length && shared.length === a.words.length) {
    return { rule: 'same-words', shared };
  }
  if (shared.length >= 2 && dice(a.words, b.words, shared.length) >= DICE_FLOOR) {
    return { rule: 'most-words', shared };
  }
  // The shorthand leads with the make and what the thing is — "TRIVENI
  // ALMIRAH UGM-WF" and "ALMIRAH TRIVENI GT3-PF" are both Triveni almirahs,
  // and nothing after those two words is shared.
  if (a.words.length >= 2 && b.words.length >= 2) {
    const startA = new Set(a.words.slice(0, 2));
    const startB = b.words.slice(0, 2);
    if (startB.length === 2 && startB.every((word) => startA.has(word))) {
      return { rule: 'same-start', shared: startB.filter((word) => startA.has(word)) };
    }
  }
  if (shared.length >= 1 && sameCodeFamily(a, b)) {
    return { rule: 'same-code-family', shared };
  }
  return null;
}

/**
 * Which of two matches to offer: the stronger rule, then a person's own
 * choice over the model's, then the one sharing more words, then the one
 * decided most recently.
 */
function beats(candidate: NearMatch, incumbent: NearMatch): boolean {
  const order: Array<(match: NearMatch) => number> = [
    (match) => STRENGTH[match.rule],
    (match) => (match.decision.byUser ? 1 : 0),
    (match) => match.shared.length,
    (match) => match.decision.decidedAt,
  ];
  for (const rank of order) {
    const mine = rank(candidate);
    const theirs = rank(incumbent);
    if (mine !== theirs) return mine > theirs;
  }
  return false;
}

/**
 * Index past decisions by their words, so a name is only compared with the
 * decisions that could possibly match it.
 */
export class DecisionIndex {
  private readonly byWord = new Map<string, number[]>();
  private readonly signatures: NameSignature[] = [];

  constructor(private readonly decisions: PastDecision[]) {
    decisions.forEach((decision, at) => {
      const signature = signatureOf(decision.rawName || decision.nameKey);
      this.signatures[at] = signature;
      for (const word of signature.words) {
        const list = this.byWord.get(word);
        if (list) list.push(at);
        else this.byWord.set(word, [at]);
      }
    });
  }

  /**
   * The best past decision for this name, or null when none is close enough.
   * `nameKey` is the name reduced for lookup, so the stored answer for this
   * very name — which the caller has already used — is not offered back.
   */
  nearest(rawName: string, nameKey: string): NearMatch | null {
    const signature = signatureOf(rawName);
    const seen = new Set<number>();
    for (const word of signature.words) for (const at of this.byWord.get(word) ?? []) seen.add(at);

    let best: NearMatch | null = null;
    for (const at of seen) {
      const decision = this.decisions[at]!;
      if (decision.nameKey === nameKey) continue;
      const found = matchRule(signature, this.signatures[at]!);
      if (!found) continue;
      const candidate: NearMatch = { decision, rule: found.rule, shared: found.shared };
      if (!best || beats(candidate, best)) best = candidate;
    }
    return best;
  }
}

/**
 * Whether a match is strong enough to stand against an answer the model gave
 * for this very name: the same words, and a person's own choice.
 */
export function outranksTheModel(match: NearMatch): boolean {
  return match.rule === 'same-words' && match.decision.byUser;
}

/** How the default is explained on the identify screen. */
export function explainMatch(match: NearMatch): string {
  const who = match.decision.byUser ? 'you chose for' : 'was worked out for';
  return `Same category as "${match.decision.rawName}", which ${who} an earlier import.`;
}

/**
 * The brand to carry over with the category.
 *
 * Either the name says it itself — "HAIER HFC-400 …" earns Haier from a Haier
 * sibling — or the two names carry the very same words, which means the same
 * shorthand for the same make: a shop writing "SAM REF-…" twice means
 * Samsung both times, whatever the code on the end. A name that shares only
 * some words is left blank for a person rather than given the neighbour's.
 */
export function brandFor(name: string, match: NearMatch): string {
  const brand = (match.decision.brand ?? '').trim();
  if (!brand) return '';
  if (match.rule === 'same-words') return brand;
  const words = new Set(signatureOf(name).words);
  const first = signatureOf(brand).words[0];
  return first && words.has(first) ? brand : '';
}
