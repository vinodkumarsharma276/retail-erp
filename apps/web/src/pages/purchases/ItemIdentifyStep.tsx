import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, CheckCircle2, Copy, Database, Globe, Loader2, Receipt, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';
import type { ClassifyItemsResponse, ItemClassification } from '@retailerp/shared-types';
import { formatINR, formatDateIN } from '@retailerp/shared-utils';
import { cn } from '../../lib/utils';
import { itemNameKey } from '../../lib/tally-import';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { Select } from '../../components/ui/select';
import { Input } from '../../components/ui/input';
import { StatCard } from '../../components/ui/card';
import {
  useClassifyItemsQuery,
  useForgetClassificationsMutation,
  useLookupItemMutation,
  useSaveClassificationsMutation,
} from '../../hooks/usePurchases';
import { useCreateCategoryMutation } from '../../hooks/useProducts';

/**
 * Saying what each item on the sheet actually is.
 *
 * A Tally purchase register is read with no guesswork, but it names products
 * in the shop's own shorthand and carries no category, brand or colour
 * column. This step fills that in, shows every answer for checking, and keeps
 * whatever gets corrected so the same names are right next month.
 */

export interface IdentifyInvoice {
  key: string;
  /** The server's key for this invoice (supplier, number, date). */
  importKey: string;
  invoiceNumber: string;
  voucherNumber: string | null;
  supplier: string;
  /** YYYY-MM-DD */
  date: string;
  units: number;
  amount: number;
  lines: Array<{ rowNumber: number; itemName: string; quantity: number; rate: number | null }>;
}

export interface IdentifyResult {
  classifications: ItemClassification[];
  /** Open the review on this one invoice, rather than on the whole sheet. */
  focus?: { supplier: string; invoiceNumber: string };
}

/** An invoice with nothing left to decide. */
export interface DoneInvoice {
  status: 'imported' | 'recorded' | 'discarded';
  purchaseId?: string;
}

interface Props {
  /** Distinct item names from the sheet. */
  itemNames: string[];
  /**
   * The sheet read as invoices, each with the lines it carries.
   *
   * The screen is laid out this way because that is how the paper looks: a
   * bill from a supplier with things on it. A product that arrives on two
   * bills shows under both, and is still one decision — the choice is held
   * against the item name, so changing it in one place changes it in both.
   */
  invoices: IdentifyInvoice[];
  /** Invoices already imported, already on file or set aside, by `importKey`. */
  done?: Map<string, DoneInvoice>;
  /**
   * Every category with its full path: for the dropdowns, and so a new one
   * approved on this screen can be filed under any of them, at any depth.
   */
  categoryOptions: Array<{ id: string; label: string }>;
  /**
   * True when the sheet carried a model number column of its own.
   *
   * Then no model has to be dug out of an item name, so a row must not be
   * flagged for lacking one. The classifier may still shorten it — parting
   * "TRIVENI GT3D-PF" into a brand and a model — and that refinement stands.
   */
  modelFromSheet?: boolean;
  /** HSN code per item name, when the sheet has an HSN column. */
  hsnCodes?: Record<string, string>;
  onBack: () => void;
  onContinue: (result: IdentifyResult) => void;
  continuing: boolean;
}

type Edited = Record<
  string,
  Partial<Pick<ItemClassification, 'categoryId' | 'brand' | 'modelNumber' | 'color' | 'isDemoUnit' | 'attributes'>>
>;

/**
 * At or below this, a person should look. Inclusive, and deliberately high.
 *
 * Two real misses set it: a sound bar read as a sewing machine at exactly
 * 0.6, and a Whirlpool refrigerator read as a car battery at 0.7 — both
 * names carrying a model code and no word saying what the thing is. A row
 * flagged needlessly costs a glance; a wrong category is stored, reused
 * for every later import, and ends up on the stock.
 */
const LOW_CONFIDENCE = 0.75;

/**
 * Invoices drawn per page of the table. A seven-month sheet is 600+ invoices
 * and thousands of rows of inputs; drawing them all made every click on the
 * page wait for the browser to lay the whole table out again.
 */
const INVOICES_PER_PAGE = 50;

/** Whether a make is known. Required: every unit is stored under one. */
function hasBrand(item: ItemClassification): boolean {
  return item.brand.trim().length > 0;
}

/**
 * A machine answer worth a person's glance: a shaky guess, or one the bill's
 * HSN contradicts. A stored guess counts too — it was never more certain for
 * having been saved, and hiding it on every later import is how a 0.5 guess
 * went unchecked for weeks.
 */
function isUnsure(item: ItemClassification): boolean {
  // A category borrowed from a sibling name counts: it was a sound default,
  // not a decision about this item.
  const machine = item.decidedBy === 'ai' || item.decidedBy === 'cache' || item.decidedBy === 'similar';
  return (machine && item.confidence <= LOW_CONFIDENCE) || Boolean(item.hsnMismatch);
}

/**
 * Whether a real model number is known.
 *
 * The classifier falls back to the sheet’s own wording when it cannot pick
 * a model out, so a model identical to the raw name means it found none.
 */
function modelFoundInName(item: ItemClassification): boolean {
  const model = item.modelNumber.trim();
  return model.length > 0 && model.toLowerCase() !== item.rawName.trim().toLowerCase();
}

export function ItemIdentifyStep(props: Props) {
  /** A sheet that states the model has already answered; otherwise look. */
  const hasModel = (item: ItemClassification) =>
    props.modelFromSheet === true || modelFoundInName(item);
  const [refreshToken, setRefreshToken] = useState(0);
  const [forceReask, setForceReask] = useState(false);
  // Two requests side by side. The stored answers come back at once and fill
  // the screen; the normal request, which may need minutes of model calls and
  // web searches for whatever is new, replaces them when it lands. A sheet
  // reopened from "Under review" used to sit on a spinner for that whole run
  // although almost every item was already worked out.
  const quick = useClassifyItemsQuery(props.itemNames, { hsnCodes: props.hsnCodes, cacheOnly: true });
  const full = useClassifyItemsQuery(props.itemNames, { refreshToken, forceReask, hsnCodes: props.hsnCodes });
  /** The full answer is still being worked out behind what is shown. */
  const working = !full.data && !full.isError;
  /** Names the background request is still asking about. */
  const stillToAsk = useMemo(
    () => new Set(full.data ? [] : quick.data?.stillToAsk ?? []),
    [full.data, quick.data],
  );
  const classify = {
    data: full.data ?? quick.data,
    // Only block the screen while there is nothing at all to show.
    isPending: !full.data && !quick.data && !full.isError,
    isError: !full.data && !quick.data && full.isError,
    error: full.error,
    isFetching: full.isFetching,
  };
  const saveCorrections = useSaveClassificationsMutation();
  const lookup = useLookupItemMutation();
  const forget = useForgetClassificationsMutation();

  const [edited, setEdited] = useState<Edited>({});
  const [onlyProblems, setOnlyProblems] = useState(false);
  /** Imported, already recorded and discarded invoices are hidden unless asked for. */
  const [showDone, setShowDone] = useState(false);
  const [shownInvoices, setShownInvoices] = useState(INVOICES_PER_PAGE);
  /** The row a web lookup is running for, and what each lookup reported. */
  const [lookingUp, setLookingUp] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [lookupNotes, setLookupNotes] = useState<Record<string, string>>({});

  const items: ItemClassification[] = classify.data?.classifications ?? [];

  const suggestions = classify.data?.suggestedCategories ?? [];

  /** Ask the model again, even for names already answered. */
  const reaskEverything = () => {
    setEdited({});
    setForceReask(true);
    setRefreshToken((token) => token + 1);
  };

  /**
   * Run the step again without re-asking about names already settled —
   * what is wanted after new categories are added, when only the items that
   * had nowhere to go need looking at again.
   */
  const recheck = useCallback(() => {
    setForceReask(false);
    setRefreshToken((token) => token + 1);
  }, []);

  /**
   * Categories just approved in the panel below.
   *
   * The items that asked for each one are filed under it and remembered
   * before the step runs again, so the re-identify answers them from the
   * store instead of putting the whole sheet to the model a second time.
   */
  const categoriesCreated = useCallback(
    async (created: Array<{ suggestionName: string; categoryId: string }>) => {
      const byName = new Map(created.map((entry) => [entry.suggestionName.toLowerCase(), entry.categoryId]));
      const filed = (classify.data?.classifications ?? []).flatMap((item) => {
        const categoryId = item.suggestedCategory
          ? byName.get(item.suggestedCategory.name.toLowerCase())
          : undefined;
        return categoryId ? [{ ...item, categoryId }] : [];
      });
      if (filed.length > 0) {
        try {
          await saveCorrections.mutateAsync({
            classifications: filed.map((item) => ({
              nameKey: item.nameKey,
              rawName: item.rawName,
              categoryId: item.categoryId,
              brand: item.brand,
              modelNumber: item.modelNumber,
              color: item.color,
              attributes: item.attributes,
              isDemoUnit: item.isDemoUnit,
            })),
          });
        } catch {
          // Not worth stopping for: the re-identify below still places them,
          // it just costs a model call.
        }
      }
      recheck();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [classify.data, recheck],
  );

  /** An item as it now stands, with any correction applied. */
  const resolve = (item: ItemClassification): ItemClassification => {
    const change = edited[item.nameKey];
    if (!change) return item;
    const categoryId = change.categoryId !== undefined ? change.categoryId : item.categoryId;
    return {
      ...item,
      ...change,
      categoryId,
      categoryLabel:
        change.categoryId !== undefined
          ? props.categoryOptions.find((option) => option.id === change.categoryId)?.label ?? null
          : item.categoryLabel,
      // A category picked by hand answers the HSN doubt.
      hsnMismatch: change.categoryId !== undefined ? null : item.hsnMismatch,
    };
  };

  const resolved = useMemo(() => items.map(resolve), [items, edited, props.categoryOptions]);

  const counts = useMemo(() => {
    let ready = 0;
    let noCategory = 0;
    let noBrand = 0;
    let noModel = 0;
    let lowConfidence = 0;
    let demo = 0;
    for (const item of resolved) {
      if (!item.categoryId) noCategory += 1;
      if (!hasBrand(item)) noBrand += 1;
      // The sheet is sometimes too terse to carry a model. Without one there
      // is nothing to look the product up by, so it has to be typed in.
      if (!hasModel(item)) noModel += 1;
      if (item.categoryId && hasBrand(item) && hasModel(item)) {
        ready += 1;
        if (isUnsure(item)) lowConfidence += 1;
      }
      if (item.isDemoUnit) demo += 1;
    }
    return { ready, noCategory, noBrand, noModel, lowConfidence, demo };
  }, [resolved]);

  /**
   * Lines in the sheet, which is more than the number of products: the same
   * item bought on four bills is four lines and one thing to identify.
   */
  const lineCount = useMemo(
    () => props.invoices.reduce((sum, invoice) => sum + invoice.lines.length, 0),
    [props.invoices],
  );

  const resolvedByKey = useMemo(
    () => new Map(resolved.map((item) => [item.nameKey, item])),
    [resolved],
  );

  /** An item still wanting a person: no category, make, model, or a shaky guess. */
  const needsAttention = (item: ItemClassification) =>
    !item.categoryId || !hasBrand(item) || !hasModel(item) || isUnsure(item);

  /** The item names the table should show at all. */
  const visibleKeys = useMemo(() => {
    if (!onlyProblems) return new Set(resolved.map((item) => item.nameKey));
    return new Set(resolved.filter(needsAttention).map((item) => item.nameKey));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolved, onlyProblems]);

  /**
   * Invoices worth showing, in the order the sheet has them. Filtering down
   * to what needs attention hides an invoice entirely once none of its lines
   * do, rather than leaving an empty heading behind.
   */
  const doneOf = (invoice: IdentifyInvoice) => props.done?.get(invoice.importKey);
  const doneCount = useMemo(
    () => props.invoices.filter((invoice) => props.done?.has(invoice.importKey)).length,
    [props.invoices, props.done],
  );
  const visibleInvoices = useMemo(
    () =>
      props.invoices.filter((invoice) =>
        props.done?.has(invoice.importKey)
          ? showDone && !onlyProblems
          : invoice.lines.some((line) => visibleKeys.has(itemNameKey(line.itemName))),
      ),
    [props.invoices, props.done, visibleKeys, showDone, onlyProblems],
  );
  const pagedInvoices = useMemo(() => visibleInvoices.slice(0, shownInvoices), [visibleInvoices, shownInvoices]);
  const change = useCallback(
    (nameKey: string, patch: Edited[string]) =>
      setEdited((current) => ({ ...current, [nameKey]: { ...current[nameKey], ...patch } })),
    [],
  );

  /**
   * Drop the stored answer for this name and work it out again.
   *
   * Only the forgotten name costs a call — every other name on the sheet
   * still comes back from the store.
   */
  const reaskOne = (item: ItemClassification) => {
    setForgetting(item.nameKey);
    forget.mutate(
      { nameKeys: [item.nameKey] },
      {
        onSuccess: () => {
          setEdited((current) => {
            const next = { ...current };
            delete next[item.nameKey];
            return next;
          });
          setLookupNotes((notes) => {
            const next = { ...notes };
            delete next[item.nameKey];
            return next;
          });
          recheck();
        },
        onSettled: () => setForgetting(null),
      },
    );
  };

  /** Fetch this product’s specifications from the web and fill them in. */
  const findDetails = (item: ItemClassification) => {
    if (!item.categoryId || !hasBrand(item) || !hasModel(item)) return;
    setLookingUp(item.nameKey);
    lookup.mutate(
      {
        nameKey: item.nameKey,
        rawName: item.rawName,
        brand: item.brand,
        modelNumber: item.modelNumber,
        categoryId: item.categoryId,
      },
      {
        onSuccess: (result) => {
          // Only fill what is still empty. The item name is the shop's own
          // record of what it bought — "(4+128)" means 128GB — so a search
          // that reads the model differently must not overwrite it.
          const added: Record<string, string> = {};
          const alreadyKnown: string[] = [];
          for (const [name, value] of Object.entries(result.attributes)) {
            if (String(item.attributes[name] ?? '').trim()) alreadyKnown.push(name);
            else added[name] = value;
          }
          if (Object.keys(added).length > 0) {
            change(item.nameKey, { attributes: { ...item.attributes, ...added } });
          }
          setLookupNotes((notes) => ({
            ...notes,
            [item.nameKey]: Object.keys(added).length
              ? `Added ${Object.keys(added).join(', ')}.${alreadyKnown.length ? ` Kept ${alreadyKnown.join(', ')} from the item name.` : ''}`
              : alreadyKnown.length
                ? `Nothing new — the item name already gives ${alreadyKnown.join(', ')}.`
                : result.message ?? 'Nothing was found for this model.',
          }));
        },
        onError: (error) => {
          const e = error as { response?: { data?: { error?: string } }; message?: string };
          setLookupNotes((notes) => ({
            ...notes,
            [item.nameKey]: e?.response?.data?.error ?? e?.message ?? 'The lookup failed.',
          }));
        },
        onSettled: () => setLookingUp(null),
      },
    );
  };

  /**
   * The row callbacks, kept the same object across renders so a memoised row
   * re-renders only when its own item changes. Typing in one row's brand must
   * not redraw every other line of a sheet with thousands of them.
   */
  const latest = useRef({ reaskOne, findDetails });
  useEffect(() => {
    latest.current = { reaskOne, findDetails };
  });
  const rowActions = useMemo<RowActions>(
    () => ({
      change,
      reaskOne: (item) => latest.current.reaskOne(item),
      findDetails: (item) => latest.current.findDetails(item),
    }),
    [change],
  );

  const continueOn = async (focus?: IdentifyResult['focus']) => {
    // Keep every correction so these names come back right next time.
    const corrections = resolved.filter((item) => edited[item.nameKey] && item.categoryId);
    if (corrections.length > 0) {
      try {
        await saveCorrections.mutateAsync({
          classifications: corrections.map((item) => ({
            nameKey: item.nameKey,
            rawName: item.rawName,
            categoryId: item.categoryId,
            brand: item.brand,
            modelNumber: item.modelNumber,
            color: item.color,
            attributes: item.attributes,
            isDemoUnit: item.isDemoUnit,
          })),
        });
      } catch {
        // Not worth stopping the import over; the choice still applies to it.
      }
    }
    props.onContinue({ classifications: resolved, focus });
  };
  // Stable for the memoised invoice headings, always calling the latest version.
  const continueRef = useRef(continueOn);
  useEffect(() => {
    continueRef.current = continueOn;
  });
  const reviewInvoice = useCallback(
    (invoice: IdentifyInvoice) => continueRef.current({ supplier: invoice.supplier, invoiceNumber: invoice.invoiceNumber }),
    [],
  );

  if (classify.isPending) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card py-16">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        <p className="text-sm font-medium">Working out what these {props.itemNames.length} items are…</p>
        <p className="max-w-md text-center text-xs text-muted-foreground">
          The sheet names products in your own shorthand, with no category or brand column. Names seen on an earlier
          import are answered straight away.
        </p>
      </div>
    );
  }

  if (classify.isError) {
    const e = classify.error as { response?: { data?: { error?: string } }; message?: string };
    return (
      <div className="space-y-4 rounded-lg border border-destructive/40 bg-destructive/5 p-6">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
          <div>
            <p className="font-medium">The items could not be identified</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {e?.response?.data?.error ?? e?.message ?? 'Something went wrong.'}
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={props.onBack}>
            Back
          </Button>
          <Button onClick={reaskEverything}>Try again</Button>
        </div>
      </div>
    );
  }

// A missing category stops the import, because a product has nowhere to go
// without one — but only that product's invoices: the rest of the sheet can
// go ahead, and the unfinished ones are fixed on the next screen. A missing
// model blocks nothing: the unit is real, and the gap is carried onto the
// product list to be filled in later.
  const unfinished = counts.noCategory > 0 || counts.noBrand > 0;

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard label="Products identified" value={counts.ready} tone="success" />
        <StatCard label="Products needing a category" value={counts.noCategory} tone={counts.noCategory ? 'destructive' : 'default'} />
        <StatCard label="Products needing a brand" value={counts.noBrand} tone={counts.noBrand ? 'destructive' : 'default'} />
        <StatCard label="Products needing a model" value={counts.noModel} tone={counts.noModel ? 'warning' : 'default'} />
        <StatCard label="Products worth checking" value={counts.lowConfidence} tone={counts.lowConfidence ? 'warning' : 'default'} />
        <StatCard label="Display pieces" value={counts.demo} />
      </div>

      {classify.data && (
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Database className="h-3.5 w-3.5" />
            {classify.data.fromCache} from earlier imports
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5" />
            {classify.data.fromModel} identified now
          </span>
          {classify.data.fromSimilar > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <Copy className="h-3.5 w-3.5" />
              {classify.data.fromSimilar} from a similar item
            </span>
          )}
          <button type="button" onClick={reaskEverything} className="inline-flex items-center gap-1.5 underline hover:text-foreground">
            <RefreshCw className={cn('h-3.5 w-3.5', classify.isFetching && 'animate-spin')} />
            Identify all again
          </button>
        </p>
      )}

      {working && classify.data && (
        <p className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
          {stillToAsk.size > 0
            ? `Showing what was already worked out. Still identifying ${stillToAsk.size} item name${stillToAsk.size === 1 ? '' : 's'} in the background, which can take a few minutes; anything finished is kept even if you leave.`
            : 'Showing what was already worked out. Checking for anything new…'}
        </p>
      )}

      {full.isError && quick.data && (
        <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          The remaining items could not be finished:{' '}
          {(full.error as { response?: { data?: { error?: string } }; message?: string })?.response?.data?.error ??
            (full.error as { message?: string })?.message ??
            'the request failed'}
          . Everything shown was already worked out, and anything finished before it stopped was kept.
        </p>
      )}

      {classify.data?.error && (
        <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">{classify.data.error}</p>
      )}

      {suggestions.length > 0 && (
        <NewCategoriesPanel
          suggestions={suggestions}
          categoryOptions={props.categoryOptions}
          onCreated={categoriesCreated}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {visibleInvoices.length} of {props.invoices.length} invoice{props.invoices.length === 1 ? '' : 's'}
          {' · '}
          {lineCount} item line{lineCount === 1 ? '' : 's'}
          {' · '}
          {resolved.length} distinct product{resolved.length === 1 ? '' : 's'} to identify
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={onlyProblems}
              onChange={(event) => setOnlyProblems(event.target.checked)}
              className="h-4 w-4 rounded border-border"
            />
            Only those needing attention
          </label>
          {doneCount > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={showDone}
                onChange={(event) => setShowDone(event.target.checked)}
                className="h-4 w-4 rounded border-border"
              />
              Show {doneCount} done (imported, already recorded or discarded)
            </label>
          )}
          {/* Also at the foot of the table; on a long sheet that is a long scroll away. */}
          <Button
            size="sm"
            onClick={() => continueOn()}
            loading={props.continuing || saveCorrections.isPending}
            disabled={working}
            title={working ? 'Wait for the remaining items to be identified' : undefined}
          >
            Check the invoices
          </Button>
        </div>
      </div>

      {/* One table, with each invoice announced by a heading row. Separate
          tables per invoice would let the columns drift out of line. */}
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Item</th>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 font-medium">Brand</th>
              <th className="px-3 py-2 font-medium">Model</th>
              <th className="px-3 py-2 font-medium">Colour</th>
              <th className="px-3 py-2 text-center font-medium">Display</th>
              <th className="px-3 py-2 font-medium">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {pagedInvoices.map((invoice, index) => {
              const done = doneOf(invoice);
              return (
              <Fragment key={invoice.key}>
                <InvoiceHeaderRow
                  invoice={invoice}
                  first={index === 0}
                  onReview={reviewInvoice}
                  busy={props.continuing}
                  done={done}
                />
                {/* A finished invoice's units are saved: nothing on it is decided here any more. */}
                {!done && invoice.lines.map((line) => {
                    const nameKey = itemNameKey(line.itemName);
                    if (!visibleKeys.has(nameKey)) return null;
                    const item = resolvedByKey.get(nameKey);
                    if (!item) return null;
                    return (
                      <IdentifyRow
                        key={`${invoice.key}-${line.rowNumber}`}
                        item={item}
                        units={line.quantity}
                        categoryOptions={props.categoryOptions}
                        modelFromSheet={props.modelFromSheet === true}
                        categoryChanged={edited[item.nameKey]?.categoryId !== undefined}
                        forgetting={forgetting === item.nameKey}
                        lookingUp={lookingUp === item.nameKey}
                        lookupNote={lookupNotes[item.nameKey]}
                        actions={rowActions}
                      />
                    );
                  })}
              </Fragment>
              );
            })}
            {visibleInvoices.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-sm text-muted-foreground">
                  <CheckCircle2 className="mx-auto mb-2 h-5 w-5 text-success" />
                  Nothing needs attention.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {visibleInvoices.length > pagedInvoices.length && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-muted-foreground">
            Showing {pagedInvoices.length} of {visibleInvoices.length} invoices.
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setShownInvoices((shown) => shown + INVOICES_PER_PAGE)}
          >
            Show {Math.min(INVOICES_PER_PAGE, visibleInvoices.length - pagedInvoices.length)} more
          </Button>
          <button
            type="button"
            onClick={() => setShownInvoices(visibleInvoices.length)}
            className="text-xs text-muted-foreground underline hover:text-foreground"
            title="Every invoice at once — the page gets slow on a large sheet"
          >
            Show all
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" onClick={props.onBack}>
          Back
        </Button>
        <Button
          onClick={() => continueOn()}
          loading={props.continuing || saveCorrections.isPending}
          disabled={working}
          title={working ? 'Wait for the remaining items to be identified' : undefined}
        >
          Check the invoices
        </Button>
        {counts.noCategory > 0 && (
          <p className="text-sm text-warning">
            {counts.noCategory} item name{counts.noCategory === 1 ? '' : 's'} still need a category.
          </p>
        )}
        {counts.noBrand > 0 && (
          <p className="text-sm text-warning">
            {counts.noBrand} item name{counts.noBrand === 1 ? '' : 's'} still need a brand. Every unit is stored
            under its make, so this one is not guessed from the item name.
          </p>
        )}
        {unfinished && (
          <p className="w-full text-xs text-muted-foreground">
            You can carry on: the invoices with these items are listed with problems and can be completed on the
            next screen, and every other invoice can be imported meanwhile.
          </p>
        )}
        {!unfinished && counts.noModel > 0 && (
          <p className="text-sm text-muted-foreground">
            {counts.noModel} item{counts.noModel === 1 ? '' : 's'} have no model number. They will be imported and
            marked as needing one, so you can fill them in from the product list.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * An invoice's heading in the table, and the gap that separates it from the
 * invoice above. Memoised: it never changes while the step is open.
 */
const InvoiceHeaderRow = memo(function InvoiceHeaderRow({
  invoice,
  first,
  onReview,
  busy,
  done,
}: {
  invoice: IdentifyInvoice;
  first: boolean;
  /** Check just this invoice and open it on the review, where it is imported on its own. */
  onReview: (invoice: IdentifyInvoice) => void;
  busy: boolean;
  /** Set when nothing is left to do: shown instead of the review button. */
  done?: DoneInvoice;
}) {
  return (
    <>
      {!first && (
        <tr aria-hidden className="bg-background">
          <td colSpan={7} className="h-4 p-0" />
        </tr>
      )}
      <tr className={done ? 'bg-muted/60' : 'bg-primary/10'}>
        <td colSpan={7} className={cn('border-l-4 px-3 py-2.5', done ? 'border-l-muted-foreground/40' : 'border-l-primary')}>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <span className="flex flex-wrap items-center gap-2">
              <Receipt className={cn('h-4 w-4 shrink-0', done ? 'text-muted-foreground' : 'text-primary')} />
              <span className="text-[15px] font-semibold">{invoice.supplier || '(no supplier named)'}</span>
              <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs">
                {invoice.invoiceNumber}
              </span>
              {invoice.voucherNumber && (
                <span className="text-xs text-muted-foreground">bill {invoice.voucherNumber}</span>
              )}
              {done ? (
                <>
                  <Badge tone={done.status === 'discarded' ? 'neutral' : 'success'} dot className="ml-1">
                    {done.status === 'imported' ? 'Imported' : done.status === 'recorded' ? 'Already recorded' : 'Discarded'}
                  </Badge>
                  {done.purchaseId && (
                    <Link to={`/purchases/${done.purchaseId}`} className="text-xs text-primary underline">
                      View purchase
                    </Link>
                  )}
                </>
              ) : (
              /* Beside the invoice number, so a wide table never scrolls it out of view. */
              <Button
                size="xs"
                className="ml-1 shadow-sm"
                disabled={busy}
                onClick={() => onReview(invoice)}
                title="Check this invoice and open it on the review, where it can be imported on its own"
              >
                Review &amp; import <ArrowRight className="ml-1 h-3 w-3" />
              </Button>
              )}
            </span>
            <span className="text-xs font-medium text-muted-foreground">
              {/^\d{4}-\d{2}-\d{2}$/.test(invoice.date) ? formatDateIN(invoice.date) : invoice.date}
              {' · '}
              {invoice.lines.length} line{invoice.lines.length === 1 ? '' : 's'}
              {' · '}
              {invoice.units} unit{invoice.units === 1 ? '' : 's'}
              {invoice.amount > 0 && <> · {formatINR(invoice.amount)}</>}
            </span>
          </div>
        </td>
      </tr>
    </>
  );
});

interface RowActions {
  change: (nameKey: string, patch: Edited[string]) => void;
  reaskOne: (item: ItemClassification) => void;
  findDetails: (item: ItemClassification) => void;
}

interface IdentifyRowProps {
  item: ItemClassification;
  units: number;
  categoryOptions: Array<{ id: string; label: string }>;
  modelFromSheet: boolean;
  categoryChanged: boolean;
  forgetting: boolean;
  lookingUp: boolean;
  lookupNote: string | undefined;
  actions: RowActions;
}

/** One line of the sheet. Memoised: only lines whose item changed redraw. */
const IdentifyRow = memo(function IdentifyRow({
  item,
  units,
  categoryOptions,
  modelFromSheet,
  categoryChanged,
  forgetting,
  lookingUp,
  lookupNote,
  actions,
}: IdentifyRowProps) {
  const modelKnown = modelFromSheet || modelFoundInName(item);
  const unsure = isUnsure(item);
  return (
    <tr className={cn(!item.categoryId && 'bg-destructive/5')}>
      <td className="max-w-[22rem] border-l-4 border-l-primary/25 py-2 pl-6 pr-3 align-top">
        <p className="text-[13px] font-medium leading-snug">{item.rawName}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {units} unit{units === 1 ? '' : 's'}
          {item.modelNumber && item.modelNumber !== item.rawName && <> · model {item.modelNumber}</>}
        </p>
        {item.note && <p className="mt-0.5 text-xs text-warning">{item.note}</p>}
        {item.hsnMismatch && <p className="mt-0.5 text-xs text-warning">{item.hsnMismatch}</p>}
      </td>
      <td className="px-3 py-2 align-top">
        <Select
          value={item.categoryId ?? ''}
          onChange={(event) => actions.change(item.nameKey, { categoryId: event.target.value || null })}
          className={cn('min-w-[13rem]', !item.categoryId && 'border-destructive')}
        >
          <option value="">Choose a category…</option>
          {categoryOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </Select>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {item.decidedBy === 'user' && <Badge tone="neutral">Your choice</Badge>}
          {item.decidedBy === 'cache' && <Badge tone="neutral">From an earlier import</Badge>}
          {item.decidedBy === 'similar' && <Badge tone="neutral">Same as a similar item</Badge>}
          {categoryChanged && <Badge tone="neutral">Changed</Badge>}
          {unsure && <Badge tone="warning">Please check</Badge>}
          {/* A stored answer can be plainly wrong. Correcting it above is
              kept as your decision; this instead throws the stored one away
              so it is worked out afresh. */}
          {(item.decidedBy === 'cache' || item.decidedBy === 'user') && (
            <button
              type="button"
              onClick={() => actions.reaskOne(item)}
              disabled={forgetting}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground underline hover:text-foreground disabled:opacity-50"
              title="Forget the stored answer and work this name out again"
            >
              <RotateCcw className={cn('h-3 w-3', forgetting && 'animate-spin')} />
              Work out again
            </button>
          )}
        </div>
      </td>
      <td className="px-3 py-2 align-top">
        <Input
          value={item.brand}
          onChange={(event) => actions.change(item.nameKey, { brand: event.target.value })}
          className="min-w-[8rem]"
          placeholder="Brand"
        />
      </td>
      <td className="px-3 py-2 align-top">
        <Input
          value={modelKnown ? item.modelNumber : ''}
          onChange={(event) => actions.change(item.nameKey, { modelNumber: event.target.value })}
          className={cn('min-w-[9rem]', !modelKnown && 'border-warning')}
          placeholder="Model number"
        />
        {!modelKnown && (
          <p className="mt-1 text-xs text-warning">
            The sheet does not say — type it in to look the details up.
          </p>
        )}
      </td>
      <td className="px-3 py-2 align-top">
        <Input
          value={item.color ?? ''}
          onChange={(event) => actions.change(item.nameKey, { color: event.target.value || null })}
          className="min-w-[8rem]"
          placeholder="—"
        />
      </td>
      <td className="px-3 py-2 text-center align-top">
        <input
          type="checkbox"
          checked={item.isDemoUnit}
          onChange={(event) => actions.change(item.nameKey, { isDemoUnit: event.target.checked })}
          className="mt-2 h-4 w-4 rounded border-border"
          aria-label={`${item.rawName} is a display piece`}
        />
      </td>
      <td className="px-3 py-2 align-top">
        <Button
          size="xs"
          variant="outline"
          onClick={() => actions.findDetails(item)}
          disabled={
            !item.categoryId || !hasBrand(item) || !modelKnown || lookingUp
          }
          loading={lookingUp}
          title={
            !modelKnown
              ? 'Enter the model number first'
              : !hasBrand(item)
                ? 'Enter the brand first'
                : !item.categoryId
                  ? 'Choose a category first'
                  : 'Search the web for this product’s details'
          }
        >
          <Globe className="mr-1 h-3 w-3" />
          Find details
        </Button>
        {Object.keys(item.attributes).length > 0 && (
          <p className="mt-1 max-w-[12rem] text-xs text-muted-foreground">
            {Object.entries(item.attributes).map(([k, v]) => `${k}: ${v}`).join(', ')}
          </p>
        )}
        {lookupNote && (
          <p className="mt-1 max-w-[12rem] text-xs text-muted-foreground">{lookupNote}</p>
        )}
      </td>
    </tr>
  );
});

interface NewCategoriesPanelProps {
  suggestions: ClassifyItemsResponse['suggestedCategories'];
  /** Every category with its full path, so a new one can be filed under any of them. */
  categoryOptions: Array<{ id: string; label: string }>;
  /**
   * Called once the ticked categories exist, with the category each
   * suggestion became, so the items that wanted it can be filed without
   * asking the model about them again.
   */
  onCreated: (created: Array<{ suggestionName: string; categoryId: string }>) => void;
}

/**
 * Product types the classifier found no category for.
 *
 * Its ticks are its own state: held in the step, every tick redrew the whole
 * item table — thousands of rows on a seven-month sheet — and took seconds.
 */
const NewCategoriesPanel = memo(function NewCategoriesPanel({
  suggestions,
  categoryOptions,
  onCreated,
}: NewCategoriesPanelProps) {
  const createCategory = useCreateCategoryMutation();
  const [approved, setApproved] = useState<Record<string, boolean>>({});
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  /** Create the categories ticked for approval, then re-identify. */
  const createApproved = async () => {
    const wanted = suggestions.filter((suggestion) => approved[suggestion.name]);
    if (wanted.length === 0) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created: Array<{ suggestionName: string; categoryId: string }> = [];
      for (const suggestion of wanted) {
        // The parent comes back as a whole path and may sit at any depth, so
        // it is matched against every category, not only the top-level ones.
        const parent = suggestion.parentName
          ? categoryOptions.find(
              (category) => category.label.toLowerCase() === suggestion.parentName!.toLowerCase(),
            )
          : undefined;
        const category = await createCategory.mutateAsync({
          name: suggestion.name,
          // A new category added here holds products directly.
          isLeaf: true,
          parentId: parent?.id ?? null,
        });
        if (category?.id) created.push({ suggestionName: suggestion.name, categoryId: category.id });
      }
      setApproved({});
      onCreated(created);
    } catch (error) {
      const e = error as { response?: { data?: { error?: string } }; message?: string };
      setCreateError(e?.response?.data?.error ?? e?.message ?? 'Could not create the categories.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
      <div>
        <p className="text-sm font-medium">
          {suggestions.length} product type{suggestions.length === 1 ? '' : 's'} in this sheet have no category yet
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Tick the ones to add to your categories. Nothing is created until you press Add.
        </p>
      </div>
      <ul className="space-y-2">
        {suggestions.map((suggestion) => (
          <li key={suggestion.name} className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              id={`new-cat-${suggestion.name}`}
              checked={Boolean(approved[suggestion.name])}
              onChange={(event) =>
                setApproved((current) => ({ ...current, [suggestion.name]: event.target.checked }))
              }
              className="mt-1 h-4 w-4 rounded border-border"
            />
            <label htmlFor={`new-cat-${suggestion.name}`} className="cursor-pointer">
              <span className="font-medium">{suggestion.name}</span>
              {suggestion.parentName && (
                <span className="text-muted-foreground"> under {suggestion.parentName}</span>
              )}
              <span className="text-muted-foreground">
                {' '}
                — {suggestion.items} item{suggestion.items === 1 ? '' : 's'}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{suggestion.examples.join(', ')}</span>
            </label>
          </li>
        ))}
      </ul>
      {createError && <p className="text-sm text-destructive">{createError}</p>}
      <Button
        size="sm"
        onClick={createApproved}
        loading={creating}
        disabled={!Object.values(approved).some(Boolean)}
      >
        Add the ticked categories
      </Button>
    </div>
  );
});
