import OpenAI from 'openai';
import type {
  ClassifyItemsRequest,
  ClassifyItemsResponse,
  ItemClassification,
  ForgetClassificationsRequest,
  ForgetClassificationsResponse,
  LookupItemRequest,
  LookupItemResponse,
  SaveClassificationsRequest,
} from '@retailerp/shared-types';
import { prisma } from '../../config/database.js';
import { config as appConfig } from '../../config/index.js';
import { aliasesFor } from '@retailerp/shared-utils';
import { placeCategory } from './category-placement.js';
import {
  DecisionIndex,
  brandFor,
  explainMatch,
  outranksTheModel,
  type NearMatch,
  type PastDecision,
} from './similar-items.js';
import { resolveProductSpecsByWebSearch } from '../ocr/providers/openai-vision.provider.js';
import { researchableAttributes } from '../ocr/researchable.js';
import { identifyProductByWebSearch } from '../ocr/providers/openai-vision.provider.js';

/**
 * Working out what an item name on a purchase sheet means.
 *
 * A Tally purchase register is otherwise completely machine-readable, so the
 * sheet is parsed outright with no model involved. The one thing it does not
 * contain is what each product *is*: there is no category, brand, colour or
 * specification column anywhere, only the shop's own shorthand in a single
 * "Particulars" cell —
 *
 *     SAM LED-UA 32H4680FUXXL          → TV › LED TV, Samsung, UA32H4680FUXXL
 *     LG W/M- T80KMMB3Z                → Washing Machine › Top Load, LG
 *     USHA Mod:-SM BANDHAN COMPOSITE   → Sewing Machine, Usha
 *     HIAER REF HRD- 2362BUSA-N/215L   → Refrigerator, Haier (name misspelt)
 *
 * No rule table survives that, which is where a language model earns its
 * place. Every answer is written to `import_item_classification`, so the same
 * names next month cost nothing, and anything corrected by hand in the
 * preview is never overwritten by a later run.
 */

const MODEL_TIMEOUT_MS = 120_000;
/**
 * Names per request. Smaller batches are markedly more accurate: at 40 the
 * model started overlooking categories that were on the list and proposing
 * duplicates of them instead.
 */
const BATCH_SIZE = 20;
/** Requests in flight at once. */
const CONCURRENCY = 3;

let client: OpenAI | null = null;
function openai(): OpenAI {
  client ??= new OpenAI({
    apiKey: appConfig.statements.openAiApiKey,
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: 2,
  });
  return client;
}

export const classifierEnabled = () => appConfig.statements.openAiApiKey.length > 0;

/** The item name reduced for lookup: lower case, single spaces, no trailing punctuation. */
export function itemNameKey(name: string): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:\-]+$/, '')
    .trim()
    .slice(0, 300);
}

// --- Category context handed to the model --------------------------------------

export interface CategoryNode {
  id: string;
  name: string;
  parentId: string | null;
  isLeaf: boolean;
  /** "Mobile > Smartphone" */
  label: string;
  /** The category's own HSN code as entered in Settings; may be blank or free text. */
  hsnCode: string | null;
  attributes: Array<{ name: string; label: string; type: string; options: string[] }>;
}

async function loadCategories(tenantId: string): Promise<CategoryNode[]> {
  const rows = await prisma.productCategory.findMany({
    where: { tenantId, isActive: true },
    select: {
      id: true,
      name: true,
      parentId: true,
      isLeaf: true,
      hsnCode: true,
      attributes: {
        where: { isActive: true },
        select: { attributeName: true, attributeLabel: true, attributeType: true, options: true },
        orderBy: { displayOrder: 'asc' },
      },
    },
    orderBy: { displayOrder: 'asc' },
  });

  const byId = new Map(rows.map((row) => [row.id, row]));
  const labelOf = (row: (typeof rows)[number]): string => {
    const parts: string[] = [row.name];
    let parentId = row.parentId;
    // Guard against a cycle in the tree rather than looping for ever.
    for (let depth = 0; parentId && depth < 10; depth += 1) {
      const parent = byId.get(parentId);
      if (!parent) break;
      parts.unshift(parent.name);
      parentId = parent.parentId;
    }
    return parts.join(' > ');
  };

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    parentId: row.parentId,
    isLeaf: row.isLeaf,
    label: labelOf(row),
    hsnCode: row.hsnCode,
    attributes: row.attributes.map((attribute) => ({
      name: attribute.attributeName,
      label: attribute.attributeLabel,
      type: String(attribute.attributeType),
      options: Array.isArray(attribute.options) ? (attribute.options as unknown[]).map(String) : [],
    })),
  }));
}

/** The category list and each category's attributes, as the prompt presents them. */
function describeCategories(categories: CategoryNode[]): string {
  const lines: string[] = [];
  for (const category of [...categories].sort((a, b) => a.label.localeCompare(b.label))) {
    const attributes = category.attributes
      .map((attribute) => {
        if (attribute.type === 'select' && attribute.options.length) {
          return `${attribute.name} (one of: ${attribute.options.join(' | ')})`;
        }
        if (attribute.type === 'checkbox') return `${attribute.name} (true/false)`;
        if (attribute.type === 'number') return `${attribute.name} (number)`;
        return attribute.name;
      })
      .join('; ');
    const heading = hsnHeading(category.hsnCode);
    // The other names this type goes by, so a supplier's wording is matched
    // to the category the shop already has instead of proposing a new one
    // beside it. "Almirah" and "Wardrobe" share no spelling; only this tells
    // the model they are the same thing.
    const known = aliasesFor(category.name);
    lines.push(
      `- ${category.label}${heading ? `  (HSN ${heading})` : ''}` +
        `${known.length ? `  (also called ${known.join(', ')})` : ''}` +
        `${attributes ? `  [attributes: ${attributes}]` : ''}`,
    );
  }
  return lines.join('\n');
}

// --- HSN cross-check -------------------------------------------------------------

/** "84183010" → "8418". Anything not starting with four digits ("HSN345", "") → null. */
export function hsnHeading(code: string | null | undefined): string | null {
  const compact = String(code ?? '').replace(/\s+/g, '');
  return /^\d{4}/.test(compact) ? compact.slice(0, 4) : null;
}

/**
 * Whether a category contradicts the HSN code the supplier printed for an item.
 *
 * The supplier's HSN is the one machine-readable statement of what a product
 * is, so it catches confident misreadings of the shop's shorthand ("HT" read
 * as home theatre on a hard-top deep freezer). The tenant's categories carry
 * HSN codes only patchily, so this objects only when it has grounds: some
 * category owns the item's heading and the choice is outside that family, or
 * the chosen category's own heading is a different one. Returns the reason,
 * or null when there is nothing to object to.
 */
export function hsnConflict(
  category: CategoryNode | null,
  itemHsn: string | null | undefined,
  categories: CategoryNode[],
): string | null {
  const heading = hsnHeading(itemHsn);
  if (!category || !heading) return null;
  const byId = new Map(categories.map((c) => [c.id, c]));
  const ancestorsOf = (node: CategoryNode): string[] => {
    const ids: string[] = [];
    let parentId = node.parentId;
    for (let depth = 0; parentId && depth < 10; depth += 1) {
      ids.push(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return ids;
  };
  // The chosen category, its parents and its sub-categories.
  const family = new Set([category.id, ...ancestorsOf(category)]);
  for (const other of categories) {
    if (ancestorsOf(other).includes(category.id)) family.add(other.id);
  }

  const owners = categories.filter((c) => hsnHeading(c.hsnCode) === heading);
  if (owners.some((owner) => family.has(owner.id))) return null;
  const own = hsnHeading(category.hsnCode);
  if (owners.length === 0) {
    return own && own !== heading
      ? `The supplier's HSN ${heading} does not match ${category.label} (HSN ${own}).`
      : null;
  }
  // Name the top of each owning family, not every sub-category under it.
  const ownerIds = new Set(owners.map((owner) => owner.id));
  const tops = owners.filter((owner) => !ancestorsOf(owner).some((id) => ownerIds.has(id)));
  return `The supplier's HSN ${heading} is for ${tops.map((t) => t.label).join(' or ')}, not ${category.label}.`;
}

/**
 * Confidence given to an answer that still contradicts the HSN after a second
 * look. At or below it a stored answer is not re-asked on the next import
 * (it already was), but it stays flagged for a person.
 */
const HSN_CONFLICT_CONFIDENCE = 0.5;

// --- Prompt ---------------------------------------------------------------------

const SYSTEM_PROMPT = `You identify products from the shorthand an Indian retail shop writes in its own accounting books.

The shop sells consumer electronics, home appliances, mobile phones and furniture. Each input is one line copied from the "Particulars" column of a Tally purchase register: the whole product description squeezed into a single cell by a shop employee, in no fixed format. Some lines end with "[HSN 84183010]" — the GST tariff code the supplier printed on the bill for that item. Your job is to say what each one is.

For every input, return one object with its index.

HSN CODES
- When a line carries an HSN code, its first four digits are the supplier's own statement of what the product is. They outrank anything you infer from the trade's abbreviations: if the name seems to say one thing and the HSN another, follow the HSN and say so in "note".
- Allowed categories that have an HSN show it as "(HSN 8418)". An item whose HSN starts with that heading belongs in that category or one of its sub-categories.
- Common headings: 8418 refrigerators and freezers (deep / chest freezers too); 8415 air conditioners; 8450 washing machines; 8528 televisions; 8517 mobile phones; 8518 speakers, sound bars, headphones, earbuds and microphones; 8519 / 8527 audio players and radios; 8509 mixer grinders and other motorised kitchen appliances; 8516 irons, geysers, kettles, induction cooktops, microwave ovens, room heaters and hair dryers; 8414 fans and kitchen chimneys; 8479 air coolers; 8421 water purifiers; 8507 batteries; 8504 inverters, UPS, stabilisers and chargers; 8471 laptops; 8452 sewing machines; 8510 trimmers and shavers; 7321 gas stoves; 9401 chairs and sofas; 9403 furniture, almirahs and wardrobes; 9404 mattresses.

CATEGORY
- "category_path" must be copied EXACTLY from the allowed category list, including the " > " separators. Choose the most specific entry that fits — prefer a child over its parent when the name makes the sub-type clear ("W/M- T80KMMB3Z" is a top loader, "FRONT LOAD" or "PX900H9SO4Z" a front loader).
- When the sub-type genuinely cannot be told from the name, use the parent category instead of guessing a child.
- **Read the whole allowed list before deciding that nothing fits.** An existing category is almost always the right answer, and proposing a new one that duplicates an entry already on the list is the single worst mistake you can make here. A dry iron or steam iron is the list's "Iron". A mixer, grinder, JMG, juicer mixer grinder or food processor is its "Mixer Grinder". A phone, smartphone or mobile handset is its "Smartphone" (a basic keypad handset is "Feature Phone"). A steel almirah is its "Wardrobe". An inverter or tubular battery is its "Inverter Battery".
- When you know what the product is but NO entry on the list could hold it: set "category_path" to null and fill "new_category". A sewing machine, a fan, a microwave oven, a speaker, a home theatre, earbuds and a deep freezer are all real products that simply may not be on the list yet; name them plainly.
- Leave BOTH null only when you cannot tell what the product is at all — see CARE below. Knowing the product but having nowhere to put it, and not knowing the product, are different answers and must not be confused: the first proposes a category, the second admits it cannot say.
- "new_category" needs a short, conventional retail name ("Fan", "Sewing Machine", "Microwave Oven", "Deep Freezer") and, as "parent", the top-level entry from the list that genuinely contains it — a deep freezer belongs with refrigeration, not with batteries. If no top-level entry genuinely contains it, use null rather than forcing a poor fit.
- Never invent a "category_path" that is not on the list.

BRAND
- Return the real, properly spelled brand name, expanding the shop's abbreviations and correcting its typos: SAM / SAM MOB / SAMSUNG → Samsung; WHIR → Whirlpool; HIAER → Haier; SPK / ZEB → Zebronics; POLYCAB → Polycab; LUMINOUS → Luminous; WHIR REF → Whirlpool; SUJATA → Sujata.
- Watch for brands that only appear mid-name, and for names where the leading token is a product type rather than a brand ("IRON MOD- GC098/30 DRY" and "DST1510/20 STEAM IRON PHILIPS" are both Philips; "SM BANDHAN DLX" is a Usha sewing machine model; "ALMIRAH TRIVENI GT3-PF" and "TRIVENI ALMIRAH UGM-WF" are both Triveni, where ALMIRAH is the product type and TRIVENI the maker).
- If no brand can be established, return an empty string and say so in "note".

PRODUCT-TYPE ABBREVIATIONS the trade uses
  W/M, WM = washing machine        REF = refrigerator          LED = LED television
  MW, MWO = microwave oven         DF = deep freezer           HT = home theatre (but see below)
  JMG = juicer mixer grinder       MG = mixer grinder           SM = sewing machine
  SPK = speaker                    AC = air conditioner         ALMIRAH = steel wardrobe
  MOB = mobile phone               PBC = plastic base cover     HA = hand attachment
  On a freezer line — DF, a model such as HFC-…, or an HSN of 8418 — "HT" means hard top, not home theatre: "HAIER HFC-500 DPW5 HT DF" is a Haier 500 L hard-top deep freezer.

MODEL NUMBER
- The manufacturer's model designation only, with the brand, the colour and any RAM/storage figures removed.
- Write it the way the manufacturer writes it. Close a gap ONLY where a space has obviously split one continuous part code: "UA 32H4680FUXXL" is "UA32H4680FUXXL", and "MH-2044 DB" is "MH-2044 DB". Never join two parts that are separate words of the name — "A6 5G" stays "A6 5G", not "A65G"; likewise "F33 5G", "A6X 5G", "Y31T", "Note 15 Pro". Suffixes such as 5G, Pro, Max, Plus, Neo and DLX are part of the model and keep their spacing.
- When in doubt, leave the spacing exactly as the sheet has it. A model is searched for on the web later, so an invented spelling is worse than an untidy one.

COLOUR
- The colour as written, in Title Case ("ICE WHITE" → "Ice White", "SAPPHIRE BLUE" → "Sapphire Blue"). Null when the name gives none. Do not treat a finish that is part of the model code as a colour.

ATTRIBUTES
- Only attribute names listed against the category you chose, as {"name","value"} pairs. Omit any you cannot read off the name. Values for a fixed-choice attribute must match one of its options exactly. RAM and storage are written as "(6+128)", "6+128GB", "8/256GB" — the first figure is RAM in GB, the second storage in GB.

DISPLAY PIECES
- Set "is_demo_unit" true when the name marks it as a shop display or demonstration unit: DUMMY, DEMO, "IN DEMO", a dummy handset. These were bought but cannot be sold as new.

CARE
- Judge only from the text and what you know of these products. Do not search the internet.
- **Some names say only a model code — "LG S40T . CINDLLK", "WHIRL- 200 IMPC PRM 1S". If no word in the name tells you the product type, and you do not genuinely recognise the code, say so: set "category_path" to null, leave "new_category" null too, give a confidence at or below 0.4, and put what you are unsure of in "note". Do not pick the category of a nearby item, and do not reach for a plausible-sounding one. A name you cannot place is a normal outcome and a person will settle it in seconds; a confident wrong answer is stored and reused for ever.**
- Half-recognising a code is not recognising it. "WHIRL- 200 IMPC PRM 1S SAPPHIRE BLISS" gives you the brand and nothing else; knowing Whirlpool does not tell you whether that code is a refrigerator or a washing machine. Say you cannot tell rather than picking the likelier-sounding one.
- "confidence" is 0 to 1 for the category and brand together. 0.6 or below means a person should check it, so use it honestly: a guess from a model code alone is not a 0.6.
- Put anything doubtful or ambiguous in "note", in one short sentence. Never pad a field with a guess to avoid leaving it empty.
- Return exactly one object per input index, and nothing else.`;

const RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'index',
          'category_path',
          'new_category',
          'brand',
          'model_number',
          'color',
          'attributes',
          'is_demo_unit',
          'confidence',
          'note',
        ],
        properties: {
          index: { type: 'integer' },
          category_path: { type: ['string', 'null'] },
          new_category: {
            type: ['object', 'null'],
            additionalProperties: false,
            required: ['name', 'parent'],
            properties: {
              name: { type: 'string' },
              parent: { type: ['string', 'null'] },
            },
          },
          brand: { type: 'string' },
          model_number: { type: 'string' },
          color: { type: ['string', 'null'] },
          attributes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'value'],
              properties: { name: { type: 'string' }, value: { type: 'string' } },
            },
          },
          is_demo_unit: { type: 'boolean' },
          confidence: { type: 'number' },
          note: { type: ['string', 'null'] },
        },
      },
    },
  },
} as const;

interface ModelItem {
  index: number;
  category_path: string | null;
  new_category: { name: string; parent: string | null } | null;
  brand: string;
  model_number: string;
  color: string | null;
  attributes: Array<{ name: string; value: string }>;
  is_demo_unit: boolean;
  confidence: number;
  note: string | null;
}

/** Run async work with a concurrency cap, keeping results in order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function askModel(
  names: string[],
  categoryList: string,
  hsnOf: (name: string) => string | undefined,
): Promise<ModelItem[]> {
  const numbered = names
    .map((name, index) => {
      const hsn = hsnOf(name);
      return `${index}. ${name}${hsn ? `  [HSN ${hsn}]` : ''}`;
    })
    .join('\n');
  const response = await openai().chat.completions.create({
    model: appConfig.statements.model,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Allowed categories (copy "category_path" exactly from this list):\n${categoryList}\n\nIdentify these ${names.length} item names:\n${numbered}`,
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'item_classifications', strict: true, schema: RESPONSE_SCHEMA as any },
    },
  });

  const message = response.choices[0]?.message;
  if (message?.refusal) throw new Error(`The model declined to classify these items: ${message.refusal}`);
  const parsed = JSON.parse(message?.content ?? '{}') as { items?: ModelItem[] };
  return Array.isArray(parsed.items) ? parsed.items : [];
}

// --- Turning the model's answer into something storable --------------------------

/** A category name reduced for comparison: lower case, letters and digits only. */
function simplify(name: string): string {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/*
 * Matching a proposal back to a category the shop already has — models reach
 * for a new one far too readily — and deciding where a genuinely new one
 * belongs both live in [category-placement](./category-placement.ts).
 */

const titleCase = (value: string) =>
  value
    .toLowerCase()
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    .trim();

function cleanAttributes(
  pairs: Array<{ name: string; value: string }>,
  category: CategoryNode | null,
): Record<string, string> {
  if (!category) return {};
  const allowed = new Map(category.attributes.map((attribute) => [attribute.name, attribute]));
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const attribute = allowed.get(pair.name);
    if (!attribute) continue;
    const value = String(pair.value ?? '').trim();
    if (!value || /^(unknown|n\/?a|none)$/i.test(value)) continue;
    if (attribute.type === 'select' && attribute.options.length) {
      const canonical = attribute.options.find((option) => option.toLowerCase() === value.toLowerCase());
      if (!canonical) continue;
      out[attribute.name] = canonical;
      continue;
    }
    if (attribute.type === 'number' && !Number.isFinite(Number(value))) continue;
    out[attribute.name] = value.slice(0, 200);
  }
  return out;
}

/** A classification with nothing resolved, used when the model is unavailable. */
function unresolved(rawName: string, note: string): ItemClassification {
  return {
    rawName,
    nameKey: itemNameKey(rawName),
    categoryId: null,
    categoryLabel: null,
    brand: '',
    modelNumber: rawName,
    color: null,
    attributes: {},
    isDemoUnit: false,
    confidence: 0,
    decidedBy: 'ai',
    suggestedCategory: null,
    note,
  };
}

/**
 * Confidence given to a category taken from a nearly identical name. Below
 * the threshold the screen checks against, on purpose: it is a sound default,
 * not a settled answer, so it stays on the "worth checking" list.
 */
const SIMILAR_NAME_CONFIDENCE = 0.5;
/** Past decisions read for near-matching. Newest first; 8,000 is years of sheets. */
const PAST_DECISIONS_LIMIT = 8000;

/** Everything decided before that carries a category, for near-matching. */
async function loadPastDecisions(tenantId: string): Promise<PastDecision[]> {
  const rows = await prisma.importItemClassification.findMany({
    where: { tenantId, categoryId: { not: null } },
    select: { nameKey: true, rawName: true, categoryId: true, brand: true, decidedBy: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
    take: PAST_DECISIONS_LIMIT,
  });
  return rows.map((row) => ({
    nameKey: row.nameKey,
    rawName: row.rawName,
    categoryId: row.categoryId!,
    brand: row.brand,
    byUser: row.decidedBy === 'user',
    decidedAt: row.updatedAt.getTime(),
  }));
}

/** A default taken from a nearly identical name settled earlier. */
function fromSimilarName(
  rawName: string,
  nameKey: string,
  match: NearMatch,
  categoryLabel: string | null,
): ItemClassification {
  return {
    rawName,
    nameKey,
    categoryId: match.decision.categoryId,
    categoryLabel,
    brand: brandFor(rawName, match),
    modelNumber: rawName,
    color: null,
    attributes: {},
    isDemoUnit: false,
    confidence: SIMILAR_NAME_CONFIDENCE,
    decidedBy: 'similar',
    suggestedCategory: null,
    note: explainMatch(match),
    hsnMismatch: null,
  };
}

export interface ClassifierContext {
  tenantId: string;
}

export const itemClassifier = {
  /**
   * Resolve each item name, answering from the stored table where possible
   * and asking the model only about names not seen before.
   */
  async classify(request: ClassifyItemsRequest, ctx: ClassifierContext): Promise<ClassifyItemsResponse> {
    // Distinct names, first spelling kept for display.
    const byKey = new Map<string, string>();
    for (const name of request.names ?? []) {
      const key = itemNameKey(name);
      if (key && !byKey.has(key)) byKey.set(key, String(name).replace(/\s+/g, ' ').trim());
    }
    const keys = [...byKey.keys()];
    // The sheet's HSN code for each name, keyed the same way.
    const hsnByKey = new Map<string, string>();
    for (const [name, code] of Object.entries(request.hsnCodes ?? {})) {
      const key = itemNameKey(name);
      const value = String(code ?? '').trim();
      if (key && value && !hsnByKey.has(key)) hsnByKey.set(key, value);
    }
    if (keys.length === 0) {
      return {
        classifications: [],
        fromCache: 0,
        fromSimilar: 0,
        fromModel: 0,
        suggestedCategories: [],
        aiEnabled: classifierEnabled(),
        stillToAsk: [],
      };
    }

    const [categories, cached, lastCategoryChange] = await Promise.all([
      loadCategories(ctx.tenantId),
      prisma.importItemClassification.findMany({
        where: { tenantId: ctx.tenantId, nameKey: { in: keys } },
      }),
      // Switched-off categories count too: switching one back on is a change.
      prisma.productCategory.aggregate({ where: { tenantId: ctx.tenantId }, _max: { updatedAt: true } }),
    ]);
    const categoriesChangedAt = lastCategoryChange._max.updatedAt?.getTime() ?? 0;
    const categoryById = new Map(categories.map((category) => [category.id, category]));
    const categoryByLabel = new Map(categories.map((category) => [category.label.toLowerCase(), category]));

    const results = new Map<string, ItemClassification>();
    /** Stored names nobody could place; a sibling name may still supply one. */
    const cachedUnplaced: string[] = [];
    /** With `cacheOnly`: names a normal request would ask the model about. */
    const stillToAsk = new Set<string>();
    /**
     * A stored answer due to be worked out again. Normally that means asking
     * now; a stored-answers-only request shows it as it stands instead, and
     * says it is still to be asked about.
     */
    const reask = (key: string) => {
      if (!request.cacheOnly) return true;
      stillToAsk.add(key);
      return false;
    };
    for (const row of cached) {
      // A correction made by hand always stands, even on a refresh.
      if (request.refresh && row.decidedBy !== 'user') continue;
      const category = row.categoryId ? categoryById.get(row.categoryId) ?? null : null;
      // The stored category was switched off or deleted since (e.g. "Small
      // Appliances" split into Hair Dryer, Trimmer…). A machine answer is
      // worked out again against today's categories; reusing it would leave
      // the item with no category for ever. A person's choice is kept, but
      // they are asked to choose again.
      const categoryGone = Boolean(row.categoryId) && !category;
      if (categoryGone && row.decidedBy !== 'user' && classifierEnabled() && reask(row.nameKey)) continue;
      // A name nobody could place is kept so that it is not paid for each
      // time a sheet is opened. The model would only say the same again —
      // unless the category list has changed since, when a type added in the
      // meantime may be exactly what it is.
      const unplaced = !row.categoryId && row.decidedBy === 'ai';
      if (unplaced && row.updatedAt.getTime() < categoriesChangedAt && classifierEnabled() && reask(row.nameKey)) continue;
      if (unplaced) cachedUnplaced.push(row.nameKey);
      const confidence = Number(row.confidence);
      // Only a plain model answer is checked: a person's choice stands, and a
      // "web" answer was already settled against this HSN.
      const hsnMismatch =
        row.decidedBy === 'ai' ? hsnConflict(category, hsnByKey.get(row.nameKey), categories) : null;
      // A stored answer the bill's HSN contradicts gets one second look. One
      // that already had it was stored at the capped confidence, so it is not
      // asked about again — it just stays flagged.
      if (hsnMismatch && confidence > HSN_CONFLICT_CONFIDENCE && classifierEnabled() && reask(row.nameKey)) continue;
      results.set(row.nameKey, {
        rawName: row.rawName,
        nameKey: row.nameKey,
        categoryId: category?.id ?? null,
        categoryLabel: category?.label ?? null,
        brand: row.brand ?? '',
        modelNumber: row.modelNumber ?? row.rawName,
        color: row.color,
        attributes: (row.attributes ?? {}) as Record<string, string>,
        isDemoUnit: row.isDemoUnit,
        confidence,
        decidedBy: row.decidedBy === 'user' ? 'user' : 'cache',
        suggestedCategory: null,
        note: categoryGone ? 'The category chosen earlier has been switched off — choose another.' : null,
        hsnMismatch,
      });
    }
    const fromCache = results.size;

    const pending = keys.filter((key) => !results.has(key));
    let error: string | undefined;
    let fromModel = 0;
    let fromSimilar = 0;

    /**
     * A name never seen before may still be a sibling of one that was: the
     * same product family with a different model code. The nearest earlier
     * decision stands in wherever the model has nothing to say — which is
     * every name when there is no key, no credit or a failed request.
     */
    const similar = new Map<string, NearMatch>();
    // A stored unplaced name gets the same look: a sibling decided since it
    // was stored is free to use, and asking the model is not.
    const lookFor = [...pending, ...cachedUnplaced];
    if (lookFor.length > 0) {
      const index = new DecisionIndex(await loadPastDecisions(ctx.tenantId));
      for (const key of lookFor) {
        const match = index.nearest(byKey.get(key)!, key);
        // A category switched off or deleted since is no help to anyone.
        if (match && categoryById.has(match.decision.categoryId)) similar.set(key, match);
      }
    }
    /** The nearest earlier decision, or nothing resolved at all. */
    const fallback = (key: string, note: string): ItemClassification => {
      const match = similar.get(key);
      if (!match) return unresolved(byKey.get(key)!, note);
      fromSimilar += 1;
      return fromSimilarName(
        byKey.get(key)!,
        key,
        match,
        categoryById.get(match.decision.categoryId)?.label ?? null,
      );
    };
    // Only where a sibling has something to offer; otherwise the stored
    // answer, with whatever brand and model it carried, stands as it was.
    for (const key of cachedUnplaced) {
      if (similar.has(key)) results.set(key, fallback(key, ''));
    }

    if (pending.length > 0 && request.cacheOnly) {
      // Nothing stored for these yet. Shown unresolved (or with a sibling's
      // category) for now; the normal request that follows works them out.
      for (const key of pending) {
        results.set(key, fallback(key, classifierEnabled() ? 'Still being identified.' : 'Not identified — no AI key configured.'));
        if (classifierEnabled()) stillToAsk.add(key);
      }
    } else if (pending.length > 0 && !classifierEnabled()) {
      error = 'Product identification is switched off. Set OPENAI_API_KEY to have item names read automatically, or choose categories by hand below.';
      for (const key of pending) results.set(key, fallback(key, 'Not identified — no AI key configured.'));
    } else if (pending.length > 0) {
      const categoryList = describeCategories(categories);
      const batches: string[][] = [];
      for (let start = 0; start < pending.length; start += BATCH_SIZE) {
        batches.push(pending.slice(start, start + BATCH_SIZE));
      }

      const answers = await mapLimit(batches, CONCURRENCY, async (batch) => {
        const names = batch.map((key) => byKey.get(key)!);
        try {
          return { batch, items: await askModel(names, categoryList, (name) => hsnByKey.get(itemNameKey(name))) };
        } catch (cause) {
          console.warn('[purchase-import] item classification failed:', cause);
          return { batch, items: null, cause };
        }
      });

      // Keyed by name, so an answer revised by the web search is stored once.
      const toStore = new Map<string, ItemClassification>();
      /** Names a web search settled against the bill's HSN; stored as "web". */
      const settledByWeb = new Set<string>();
      /**
       * Names the model actually replied about. A failed request falls back
       * to an answer that looks just like "nothing found" — but it is not an
       * answer, and keeping it would stop the name ever being asked again.
       */
      const answeredByModel = new Set<string>();
      /**
       * A name nobody could place: the model replied, with no category and no
       * new type to propose. Asking again would only get the same answer, so
       * it is kept until the category list changes. A new type proposed is not
       * kept: it becomes storable once a person approves it.
       */
      const unplaced = (item: ItemClassification) =>
        answeredByModel.has(item.nameKey) && item.decidedBy === 'ai' && !item.categoryId && !item.suggestedCategory;
      for (const answer of answers) {
        if (!answer.items) {
          error ??=
            answer.cause instanceof Error
              ? `Could not identify some items: ${answer.cause.message}`
              : 'Could not identify some items.';
          for (const key of answer.batch) {
            results.set(key, fallback(key, 'Not identified — the request to the model failed.'));
          }
          continue;
        }
        const byIndex = new Map(answer.items.map((item) => [item.index, item]));
        answer.batch.forEach((key, index) => {
          const item = byIndex.get(index);
          const rawName = byKey.get(key)!;
          if (!item) {
            results.set(key, fallback(key, 'The model returned no answer for this name.'));
            return;
          }
          let category = item.category_path
            ? categoryByLabel.get(item.category_path.toLowerCase().replace(/\s*>\s*/g, ' > ')) ?? null
            : null;
          // A proposal is placed against the tree the shop already has: it may
          // be a category it holds under another name, or a sub-type of one of
          // its families rather than a family of its own.
          let suggestion: ItemClassification['suggestedCategory'] = null;
          if (!category && item.new_category?.name) {
            const placed = placeCategory(
              { name: item.new_category.name, parent: item.new_category.parent },
              categories,
            );
            if (placed?.kind === 'existing') category = categoryById.get(placed.category.id) ?? null;
            else if (placed?.kind === 'create') {
              suggestion = { name: placed.name.slice(0, 100), parentName: placed.parent?.label ?? null };
            }
          }

          const classification: ItemClassification = {
            rawName,
            nameKey: key,
            categoryId: category?.id ?? null,
            categoryLabel: category?.label ?? null,
            brand: String(item.brand ?? '').trim().slice(0, 200),
            modelNumber: String(item.model_number ?? '').trim().slice(0, 200) || rawName,
            color: item.color ? titleCase(String(item.color)).slice(0, 50) : null,
            attributes: cleanAttributes(item.attributes, category),
            isDemoUnit: Boolean(item.is_demo_unit),
            confidence: Math.min(1, Math.max(0, Number(item.confidence) || 0)),
            decidedBy: 'ai',
            suggestedCategory: suggestion,
            note:
              item.note?.trim()
                ? item.note.trim().slice(0, 300)
                : !category && !suggestion
                  ? 'No category could be worked out from this name.'
                  : null,
            hsnMismatch: hsnConflict(category, hsnByKey.get(key), categories),
          };
          // What a sibling name was filed under earlier. It fills a category
          // the model could not work out, and stands against one it did only
          // when the two names carry the very same words and a person chose
          // it — their answer for "LG LED 32LR573B6LA" is the answer for
          // "…B6LB". Everything else the model found is kept.
          const match = similar.get(key);
          const settled = match ? categoryById.get(match.decision.categoryId) ?? null : null;
          if (
            match &&
            settled &&
            (!classification.categoryId ||
              (outranksTheModel(match) && classification.categoryId !== settled.id))
          ) {
            classification.categoryId = settled.id;
            classification.categoryLabel = settled.label;
            classification.attributes = cleanAttributes(item.attributes, settled);
            classification.suggestedCategory = null;
            classification.confidence = Math.min(classification.confidence, SIMILAR_NAME_CONFIDENCE);
            classification.decidedBy = 'similar';
            classification.note = explainMatch(match);
            classification.hsnMismatch = hsnConflict(settled, hsnByKey.get(key), categories);
            if (!classification.brand.trim()) classification.brand = brandFor(rawName, match);
            fromSimilar += 1;
          }
          results.set(key, classification);
          answeredByModel.add(key);
          // Only answers that settled on a category are worth remembering; a
          // suggestion becomes storable once the category exists, and a
          // default borrowed from another name is never stored as this name's
          // own answer — keeping it is the person's to decide.
          if (classification.categoryId && classification.decidedBy === 'ai') toStore.set(key, classification);
          fromModel += 1;
        });
      }

      // Saved now, before the web searches start. Those are the slow part — a
      // few dozen at ten to thirty seconds each — and everything used to be
      // saved in one go at the very end, so a run cut short while they were
      // going (the browser giving up after five minutes, the page left, the
      // server restarting) lost all of it, the model's answers included, and
      // the next time the sheet was opened paid for the lot again.
      await this.remember([...toStore.values()], ctx);

      // Whatever the model could not place, search for. A name that is only
      // a model code is the case it reads worst and a search engine reads
      // best, and it is a handful of items, not the whole sheet. So is an
      // answer the supplier's HSN contradicts: "HT DF" read as a home theatre
      // when the bill says 8418, refrigerators and freezers.
      const toSearch = [...results.values()].filter(
        (item) =>
          item.decidedBy === 'ai' && (item.hsnMismatch || (!item.categoryId && !item.suggestedCategory)),
      );
      if (toSearch.length > 0) {
        const paths = categories.map((category) => category.label);
        await mapLimit(toSearch, CONCURRENCY, async (item) => {
          const contradicted = item.hsnMismatch ?? null;
          try {
            const found = await identifyProductByWebSearch({
              rawName: item.rawName,
              brand: item.brand || null,
              modelNumber: item.modelNumber === item.rawName ? null : item.modelNumber,
              categoryPaths: paths,
              hsnCode: hsnByKey.get(item.nameKey) ?? null,
              doubt: contradicted,
            });
            const category = found.categoryPath
              ? categoryByLabel.get(found.categoryPath.toLowerCase().replace(/\s*>\s*/g, ' > ')) ?? null
              : null;
            if (contradicted) {
              if (category) {
                // Given the bill's HSN, the search's answer stands — even
                // where the tenant's own category HSNs disagree with it.
                const changed = category.id !== item.categoryId;
                if (changed) {
                  const allowed = new Set(category.attributes.map((attribute) => attribute.name));
                  item.attributes = Object.fromEntries(
                    Object.entries(item.attributes).filter(([name]) => allowed.has(name)),
                  );
                }
                item.categoryId = category.id;
                item.categoryLabel = category.label;
                item.suggestedCategory = null;
                item.hsnMismatch = null;
                // Changed from the first reading: still worth a glance.
                item.confidence = changed ? 0.7 : Math.max(item.confidence, 0.8);
                item.note = changed
                  ? found.note ?? `Identified from the web as ${found.productType ?? category.name}.`
                  : null;
                settledByWeb.add(item.nameKey);
                toStore.set(item.nameKey, item);
              } else {
                // The web could not settle it either: keep the answer, flagged,
                // at a confidence that stops it being asked about again.
                item.confidence = Math.min(item.confidence, HSN_CONFLICT_CONFIDENCE);
                if (found.productType) item.note = `The web says this is a ${found.productType}.`;
              }
              return;
            }
            if (category) {
              item.categoryId = category.id;
              item.categoryLabel = category.label;
              // Found, not deduced: still worth a glance before it is kept.
              item.confidence = Math.max(item.confidence, 0.7);
              item.note = found.note ?? `Identified from the web as ${found.productType ?? category.name}.`;
              toStore.set(item.nameKey, item);
            } else if (found.productType) {
              // Known product, nothing on the list named it. It may still be a
              // category the shop has, and if it is new it belongs under the
              // family it names — a "desert air cooler" under Air Cooler, not
              // beside it.
              const placed = placeCategory({ name: found.productType, parent: found.family }, categories);
              if (placed?.kind === 'existing') {
                item.categoryId = placed.category.id;
                item.categoryLabel = placed.category.label;
                item.suggestedCategory = null;
                item.confidence = Math.max(item.confidence, 0.7);
                item.note = found.note ?? `Identified from the web as ${found.productType}.`;
                toStore.set(item.nameKey, item);
              } else if (placed?.kind === 'create') {
                item.suggestedCategory = {
                  name: placed.name.slice(0, 100),
                  parentName: placed.parent?.label ?? null,
                };
                item.note = found.note ?? `The web says this is a ${found.productType}.`;
              }
            } else if (found.note) {
              item.note = found.note;
            }
          } catch (cause) {
            console.warn('[purchase-import] web identification failed:', cause);
            if (contradicted) item.confidence = Math.min(item.confidence, HSN_CONFLICT_CONFIDENCE);
          } finally {
            // Saved as each search lands, for the same reason as above — in
            // `finally` because the HSN branch returns early, and its outcome
            // is exactly what must not be lost. An answer the model gave a
            // category was already marked for keeping and now carries what the
            // search made of it; a name nobody could place is kept too (see
            // `unplaced`), so long as the model actually replied about it.
            if (toStore.has(item.nameKey) || unplaced(item)) {
              await this.remember([item], ctx, settledByWeb);
            }
          }
        });
      }
    }

    // Categories the classifier asked for that the tenant does not have.
    //
    // Grouped by name alone, never by name-and-parent: the model may file the
    // same product type under different parents across batches, and offering
    // "Sewing Machine" twice invites exactly the duplicate this is meant to
    // avoid. When the parents disagree it is guessing, so the proposal goes to
    // the top level rather than under a parent that may be wrong.
    const suggestions = new Map<
      string,
      { name: string; parentName: string | null; examples: string[]; items: number; parents: Set<string | null> }
    >();
    for (const classification of results.values()) {
      const suggestion = classification.suggestedCategory;
      if (!suggestion) continue;
      const key = simplify(suggestion.name);
      const entry = suggestions.get(key) ?? { ...suggestion, examples: [], items: 0, parents: new Set() };
      entry.items += 1;
      entry.parents.add(suggestion.parentName);
      if (entry.examples.length < 4) entry.examples.push(classification.rawName);
      suggestions.set(key, entry);
    }
    for (const entry of suggestions.values()) {
      // The parents disagree across batches, so neither is evidence. Placing
      // the name on its own gives the same answer every time — and that is
      // usually still a family, not the top level.
      if (entry.parents.size > 1) {
        const placed = placeCategory({ name: entry.name }, categories);
        entry.parentName = placed?.kind === 'create' ? placed.parent?.label ?? null : null;
      }
    }

    return {
      classifications: keys.map((key) => results.get(key)!),
      fromCache,
      fromModel,
      fromSimilar,
      suggestedCategories: [...suggestions.values()]
        .map(({ parents, ...entry }) => entry)
        .sort((a, b) => b.items - a.items),
      aiEnabled: classifierEnabled(),
      stillToAsk: [...stillToAsk],
      error,
    };
  },

  /** Store classifications, leaving anything a person decided untouched. */
  async remember(
    classifications: ItemClassification[],
    ctx: ClassifierContext,
    settledByWeb: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    for (const classification of classifications) {
      const data = {
        rawName: classification.rawName.slice(0, 300),
        categoryId: classification.categoryId,
        brand: classification.brand || null,
        modelNumber: classification.modelNumber || null,
        color: classification.color,
        attributes: classification.attributes,
        isDemoUnit: classification.isDemoUnit,
        confidence: classification.confidence,
        decidedBy:
          classification.decidedBy === 'user' ? 'user' : settledByWeb.has(classification.nameKey) ? 'web' : 'ai',
      };
      try {
        // A stored decision made by a person outranks anything a later run
        // produces, so an AI answer only updates rows not marked `user`. When
        // such a row is there, the update matches nothing and the create is
        // skipped as a duplicate — the correction stays exactly as it was.
        const updated = await prisma.importItemClassification.updateMany({
          where: {
            tenantId: ctx.tenantId,
            nameKey: classification.nameKey,
            ...(data.decidedBy === 'user' ? {} : { decidedBy: { not: 'user' } }),
          },
          data,
        });
        if (updated.count === 0) {
          await prisma.importItemClassification.createMany({
            data: [{ tenantId: ctx.tenantId, nameKey: classification.nameKey, ...data }],
            skipDuplicates: true,
          });
        }
      } catch (cause) {
        // Remembering is an optimisation; never fail an import over it.
        console.warn('[purchase-import] could not store classification:', cause);
      }
    }
  },

  /**
   * Fetch one product’s specifications from the web.
   *
   * A register says what was bought but nothing about it, so this is offered
   * per row once a brand and model are settled — either worked out by the
   * classifier or typed in by hand. Without a model there is nothing to
   * search for, which is why the model is required rather than optional.
   */
  async lookup(request: LookupItemRequest, ctx: ClassifierContext): Promise<LookupItemResponse> {
    const modelNumber = String(request.modelNumber ?? '').trim();
    if (!modelNumber) {
      return { attributes: {}, filled: [], aiEnabled: classifierEnabled(), message: 'Enter the model number first — there is nothing to search for without it.' };
    }
    if (!classifierEnabled()) {
      return { attributes: {}, filled: [], aiEnabled: false, message: 'Looking details up is switched off. Set OPENAI_API_KEY to use it.' };
    }

    const categories = await loadCategories(ctx.tenantId);
    const category = categories.find((entry) => entry.id === request.categoryId) ?? null;
    if (!category) {
      return { attributes: {}, filled: [], aiEnabled: true, message: 'Choose a category first — it decides which details are worth looking for.' };
    }
    if (category.attributes.length === 0) {
      return { attributes: {}, filled: [], aiEnabled: true, message: `${category.name} has no attributes set up, so there is nothing to fill in.` };
    }

    // Only what a search could actually establish. A demo flag or a serial
    // number is a fact about the box in the shop, and a model asked about
    // one answers anyway.
    const askable = researchableAttributes(
      category.attributes.map((attribute) => ({
        attributeName: attribute.name,
        attributeLabel: attribute.label,
        attributeType: attribute.type,
        options: attribute.options,
      })),
    );
    if (askable.length === 0) {
      return {
        attributes: {},
        filled: [],
        aiEnabled: true,
        message: `Nothing about a ${category.name} can be looked up — its fields are ones only the shop knows.`,
      };
    }

    const found = await resolveProductSpecsByWebSearch({
      brand: String(request.brand ?? '').trim() || null,
      modelNumber,
      categoryName: category.name,
      attributes: askable,
    });

    const attributes = cleanAttributes(
      Object.entries(found).map(([name, value]) => ({ name, value: String(value) })),
      category,
    );
    const byName = new Map(category.attributes.map((attribute) => [attribute.name, attribute.label]));
    const filled = Object.keys(attributes).map((name) => byName.get(name) ?? name);

    return {
      attributes,
      filled,
      aiEnabled: true,
      message: filled.length === 0 ? 'Nothing reliable was found for this model.' : undefined,
    };
  },

  /**
   * Forget stored answers for these names, so they are worked out again.
   *
   * Used when a stored answer is plainly wrong. Correcting a row by hand is
   * usually better — that is kept as a decision and never overruled — but
   * when the right answer is not obvious either, forgetting gives the
   * classifier another go without disturbing the rest of the sheet.
   */
  async forget(request: ForgetClassificationsRequest, ctx: ClassifierContext): Promise<ForgetClassificationsResponse> {
    const nameKeys = [...new Set((request.nameKeys ?? []).map(itemNameKey).filter(Boolean))];
    if (nameKeys.length === 0) return { forgotten: 0 };
    const { count } = await prisma.importItemClassification.deleteMany({
      where: { tenantId: ctx.tenantId, nameKey: { in: nameKeys } },
    });
    return { forgotten: count };
  },

  /** Save corrections made in the preview so they hold for every later import. */
  async save(request: SaveClassificationsRequest, ctx: ClassifierContext): Promise<{ saved: number }> {
    const categories = await loadCategories(ctx.tenantId);
    const categoryById = new Map(categories.map((category) => [category.id, category]));

    const rows: ItemClassification[] = [];
    for (const entry of request.classifications ?? []) {
      const nameKey = itemNameKey(entry.nameKey || entry.rawName);
      if (!nameKey) continue;
      const category = entry.categoryId ? categoryById.get(entry.categoryId) ?? null : null;
      if (entry.categoryId && !category) continue; // not this tenant's category
      rows.push({
        rawName: entry.rawName || nameKey,
        nameKey,
        categoryId: category?.id ?? null,
        categoryLabel: category?.label ?? null,
        brand: (entry.brand ?? '').trim().slice(0, 200),
        modelNumber: (entry.modelNumber ?? '').trim().slice(0, 200) || entry.rawName,
        color: entry.color ? String(entry.color).slice(0, 50) : null,
        attributes: cleanAttributes(
          Object.entries(entry.attributes ?? {}).map(([name, value]) => ({ name, value: String(value) })),
          category,
        ),
        isDemoUnit: Boolean(entry.isDemoUnit),
        confidence: 1,
        decidedBy: 'user',
        suggestedCategory: null,
        note: null,
      });
    }

    await this.remember(rows, ctx);
    return { saved: rows.length };
  },
};
