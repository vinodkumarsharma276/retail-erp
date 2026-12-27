import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  Globe,
  Loader2,
  Upload,
} from 'lucide-react';
import type {
  Distributor,
  DistributorOverwriteField,
  ImportAttributeDefinition,
  ImportSourceFormat,
  PurchaseImportDraft,
  PurchaseImportPreview,
  PurchaseImportPreviewInvoice,
  PurchaseImportRequest,
  PurchaseImportResult,
  PurchaseImportRow,
  ProductCategory,
  ProductEnrichBatchModel,
} from '@retailerp/shared-types';
import { formatINR, formatDateIN, guessCityFromAddress, importInvoiceKey } from '@retailerp/shared-utils';
import { cn } from '../../lib/utils';
import {
  IMPORT_FIELDS,
  autoMap,
  detectHeaderRow,
  mapRows,
  parseDateCell,
  readWorkbook,
  sampleValue,
  type ColumnMapping,
  type ImportFieldKey,
  type ParsedWorkbook,
} from '../../lib/purchase-import';
import {
  applyClassifications,
  checkAgainstGrandTotal,
  describeTallyRead,
  itemNameKey,
  looksLikeTallyRegister,
  readTallyRegister,
  type TallyRead,
} from '../../lib/tally-import';
import {
  describePurchaseSheet,
  readPurchaseSheet,
  type PurchaseSheetRead,
} from '../../lib/purchase-sheet-import';
import {
  describeUnbilledSheet,
  readUnbilledSheet,
  type CategoryChoice,
  type UnbilledRead,
} from '../../lib/unbilled-import';
import { ItemIdentifyStep, type DoneInvoice, type IdentifyInvoice } from './ItemIdentifyStep';
import {
  useCreateImportDraftMutation,
  useDiscardDraftInvoicesMutation,
  useDiscardImportDraftMutation,
  useImportDraftQuery,
  useLookupItemMutation,
  usePurchaseImportCommitMutation,
  usePurchaseImportPreviewMutation,
  useSaveClassificationsMutation,
} from '../../hooks/usePurchases';
import { RecordedInvoiceNotice } from '../../components/RecordedInvoice';
import { ItemEditor, ProductDetails, SupplierPanel, type ItemPatch, type SupplierActions } from './ImportInvoiceParts';
import { ImportSuppliersDialog, type SupplierToAdd } from './ImportSuppliersDialog';
import {
  useCategoryTreeQuery,
  useEnrichBatchMutation,
  useEnrichBatchStatusQuery,
} from '../../hooks/useProducts';
import { useShopStore, isAllShops } from '../../stores/shop-store';
import { PageHeader } from '../../components/PageHeader';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { AddDistributorDialog } from '../../components/AddDistributorDialog';
import { usePermission } from '../../hooks/usePermission';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { Select } from '../../components/ui/select';
import { CategoryPurchaseModeContext, CategorySelect } from '../../components/CategorySelect';
import { Input } from '../../components/ui/input';
import { Tabs } from '../../components/ui/tabs';
import { StatCard } from '../../components/ui/card';

type Step = 'upload' | 'map' | 'identify' | 'review' | 'done';

/** How the sheet was read, kept with the saved import so a resumed one is handled the same way. */
interface SheetMeta {
  sourceFormat: ImportSourceFormat;
  billed: boolean;
  period?: string;
  sheetOwnerName?: string;
}
type InvoiceFilter = 'all' | 'ready' | 'problems' | 'duplicates' | 'possible' | 'discarded';

const PAGE_SIZE = 50;

function columnLetter(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Leaf categories with their full path, for the "map this product type" selects. */
function flattenCategories(tree: ProductCategory[] | undefined): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  const walk = (nodes: ProductCategory[], trail: string[]) => {
    for (const n of nodes) {
      const path = [...trail, n.name];
      if (!n.children || n.children.length === 0) out.push({ id: n.id, label: path.join(' › ') });
      else walk(n.children, path);
    }
  };
  walk(tree ?? [], []);
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

function apiError(error: unknown): string {
  const e = error as { response?: { data?: { error?: string; message?: string } }; message?: string };
  return e?.response?.data?.error ?? e?.response?.data?.message ?? e?.message ?? 'Something went wrong.';
}

export function PurchaseImportPage() {
  const shopId = useShopStore((s) => s.currentShopId);
  const shopName = useShopStore((s) => s.currentShopName);
  const shopCode = useShopStore((s) => s.currentShopCode);
  const allShops = isAllShops(shopId);

  const [step, setStep] = useState<Step>('upload');
  const [workbook, setWorkbook] = useState<ParsedWorkbook | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [headerRow, setHeaderRow] = useState(0);
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [fillDown, setFillDown] = useState(true);
  const [rows, setRows] = useState<PurchaseImportRow[]>([]);
  const [skippedRows, setSkippedRows] = useState<number[]>([]);
  const [categoryMap, setCategoryMap] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<PurchaseImportPreview | null>(null);
  const [markPaid, setMarkPaid] = useState(false);
  const [paymentMode, setPaymentMode] = useState<'cash' | 'upi' | 'bank_transfer' | 'cheque'>('bank_transfer');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [result, setResult] = useState<PurchaseImportResult | null>(null);
  // Set when the file is a Tally purchase register, which is read outright
  // rather than column-mapped.
  const [tally, setTally] = useState<TallyRead | null>(null);
  // The shop's own purchase sheet: flat columns, with IMEI numbers.
  const [purchaseSheet, setPurchaseSheet] = useState<PurchaseSheetRead | null>(null);
  // Goods bought without a bill: no tax, and the shop’s own invoice numbers.
  const [unbilled, setUnbilled] = useState<UnbilledRead | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [updateDistributors, setUpdateDistributors] = useState(true);
  /** The person's answers on the review: which supplier is which, and what to change on file. */
  const [distributorChoices, setDistributorChoices] = useState<Record<string, string>>({});
  const [distributorOverwrites, setDistributorOverwrites] = useState<Record<string, DistributorOverwriteField[]>>({});
  /** The import record every invoice from this file goes into, once the first is imported. */
  const [batchId, setBatchId] = useState<string | null>(null);
  /** Every import made from this file so far, latest outcome per invoice. */
  const [importRuns, setImportRuns] = useState<PurchaseImportResult[]>([]);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  /** What each web lookup found, by sheet row. */
  const [lookupNotes, setLookupNotes] = useState<Record<number, string>>({});
  const [findingRows, setFindingRows] = useState<Set<number>>(new Set());
  /** One invoice chosen on the identify step, shown alone on the review. */
  const [reviewFocus, setReviewFocus] = useState<{ supplier: string; invoiceNumber: string } | null>(null);
  /** The sheet's supplier being added through the distributor form. */
  const [addingSupplier, setAddingSupplier] = useState<PurchaseImportPreviewInvoice['distributor'] | null>(null);
  /** The sheet's new suppliers, frozen while the bulk-add dialog is open. */
  const [bulkSuppliers, setBulkSuppliers] = useState<SupplierToAdd[] | null>(null);
  const canAddDistributor = usePermission('distributors.create');
  const canImportBilled = usePermission('purchases.create');
  const canImportUnbilled = usePermission('purchases.create_unbilled');

  // --- The saved import -------------------------------------------------------------
  // A sheet is kept in the database from the moment it is read, and every check
  // saves the rows and answers with it. The page address carries its id, so a
  // refresh, a closed tab or the next day picks the review up where it was.
  const navigate = useNavigate();
  const { draftId: routeDraftId } = useParams<{ draftId?: string }>();
  const [searchParams] = useSearchParams();
  const [draftId, setDraftId] = useState<string | null>(null);
  /** The rows as the sheet was read, before any item was identified. */
  const [sourceRows, setSourceRows] = useState<PurchaseImportRow[]>([]);
  const [sheetMeta, setSheetMeta] = useState<SheetMeta | null>(null);
  /** Invoices set aside: never imported, and off the "Under review" list. */
  const [discardedKeys, setDiscardedKeys] = useState<Set<string>>(new Set());
  const [resumed, setResumed] = useState<{ createdAt: string; createdByName: string | null } | null>(null);
  const [draftSaveError, setDraftSaveError] = useState<string | null>(null);
  const [confirmDiscardAll, setConfirmDiscardAll] = useState(false);
  const createDraft = useCreateImportDraftMutation();
  const discardInvoicesMutation = useDiscardDraftInvoicesMutation();
  const discardDraftMutation = useDiscardImportDraftMutation();
  // Fetched only when the address names an import this page is not already holding.
  const draftQuery = useImportDraftQuery(routeDraftId, routeDraftId !== undefined && routeDraftId !== draftId);

  const previewMutation = usePurchaseImportPreviewMutation();
  const commitMutation = usePurchaseImportCommitMutation();
  const lookupMutation = useLookupItemMutation();
  const saveCorrections = useSaveClassificationsMutation();
  const { data: categoryTree } = useCategoryTreeQuery();
  const categoryOptions = useMemo(() => flattenCategories(categoryTree), [categoryTree]);
  /** Every category by name, so a sheet naming its own types can be matched. */
  const categoryChoices = useMemo<CategoryChoice[]>(() => {
    const out: CategoryChoice[] = [];
    const walk = (nodes: ProductCategory[], parentName: string | null) => {
      for (const node of nodes) {
        out.push({ id: node.id, name: node.name, parentName });
        if (node.children?.length) walk(node.children, node.name);
      }
    };
    walk(categoryTree ?? [], null);
    return out;
  }, [categoryTree]);

  /**
   * The sheet grouped the way the paper is: a bill from a supplier, with
   * the things on it underneath.
   *
   * A product arriving on two bills appears under both. That is not two
   * decisions — what it is, is held against the item name — so setting it
   * in either place sets it in both.
   */
  const identifyInvoices = useMemo<IdentifyInvoice[]>(() => {
    const byKey = new Map<string, IdentifyInvoice>();
    for (const row of sourceRows) {
      const key = `${row.distributorName}|${row.invoiceNumber}`;
      let invoice = byKey.get(key);
      if (!invoice) {
        invoice = {
          key,
          importKey: importInvoiceKey(row),
          invoiceNumber: row.invoiceNumber,
          voucherNumber: row.voucherNumber ?? null,
          supplier: row.distributorName,
          date: row.invoiceDate,
          units: 0,
          amount: 0,
          lines: [],
        };
        byKey.set(key, invoice);
      }
      invoice.units += row.quantity;
      invoice.amount += row.amount ?? (row.rate ?? 0) * row.quantity;
      invoice.lines.push({
        rowNumber: row.rowNumber,
        itemName: row.modelNumber,
        quantity: row.quantity,
        rate: row.rate ?? null,
      });
    }
    return [...byKey.values()];  }, [sourceRows]);

  /** The HSN code the sheet gives each item name, for the classifier to check against. */
  const itemHsnCodes = useMemo(() => {
    const codes: Record<string, string> = {};
    for (const row of sourceRows) {
      const hsn = row.hsnCode?.trim();
      if (hsn && !(row.modelNumber in codes)) codes[row.modelNumber] = hsn;
    }
    return codes;
  }, [sourceRows]);

  /** Distinct item names, in sheet order — what the identify step works out. */
  const identifyItemNames = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const row of sourceRows) {
      const k = row.modelNumber.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      names.push(row.modelNumber);
    }
    return names;
  }, [sourceRows]);

  /** Read outright and identified, rather than mapped column by column. */
  const readOutright = sheetMeta !== null && sheetMeta.sourceFormat !== 'mapped_columns';

  /**
   * Keep the sheet as read. Until it is saved the page still works — it just
   * cannot be picked up again later, which is said on screen.
   */
  const keepSheet = (
    readRows: PurchaseImportRow[],
    meta: SheetMeta,
    stage: 'identify' | 'review',
    name: string,
    skipped: number[],
    then?: (id: string | null) => void,
  ) => {
    setSourceRows(readRows);
    setSheetMeta(meta);
    unsavedSheet.current = { readRows, meta, stage, name, skipped };
    saveSheet(then);
  };

  /**
   * The sheet as read, while it has not been saved yet. A failed save is
   * tried again — from the warning's button, and on its own before the next
   * check or import — rather than given up on: a sheet that is never saved
   * is gone the moment the page is left.
   */
  const unsavedSheet = useRef<{
    readRows: PurchaseImportRow[];
    meta: SheetMeta;
    stage: 'identify' | 'review';
    name: string;
    skipped: number[];
  } | null>(null);

  const saveSheet = (then?: (id: string | null) => void) => {
    const sheetToSave = unsavedSheet.current;
    if (!sheetToSave) {
      then?.(draftId);
      return;
    }
    const { readRows, meta, stage, name, skipped } = sheetToSave;
    setDraftSaveError(null);
    createDraft.mutate(
      { fileName: name, ...meta, stage, rows: readRows, skippedRows: skipped },
      {
        onSuccess: (draft) => {
          unsavedSheet.current = null;
          setDraftId(draft.id);
          navigate(`/purchases/import/${draft.id}`, { replace: true });
          then?.(draft.id);
        },
        onError: (error) => {
          setDraftSaveError(apiError(error));
          then?.(null);
        },
      },
    );
  };


  const sheet = workbook?.sheets[sheetIndex];
  const headers = sheet?.rows[headerRow] ?? [];

  // --- Step 1: read the file -------------------------------------------------
  const loadFile = async (file: File) => {
    setReadError(null);
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) {
      setReadError('Choose an Excel (.xlsx or .xls) or CSV file.');
      return;
    }
    if (file.size > 30 * 1024 * 1024) {
      setReadError('That file is over 30 MB. Export a shorter date range from Tally and import it in parts.');
      return;
    }
    setReading(true);
    try {
      const wb = await readWorkbook(file);
      const usable = wb.sheets.findIndex((s) => s.rows.length > 1);
      if (usable === -1) {
        setReadError('The file has no rows.');
        return;
      }
      // Start on the sheet with the most rows.
      const biggest = wb.sheets.reduce((best, s, i) => (s.rows.length > wb.sheets[best].rows.length ? i : best), usable);
      const hdr = detectHeaderRow(wb.sheets[biggest].rows);
      setWorkbook(wb);
      setSheetIndex(biggest);
      setHeaderRow(hdr);
      setMapping(autoMap(wb.sheets[biggest].rows[hdr] ?? []));
      setFileName(file.name);

      // Purchases without a bill first: that sheet has no quantity column,
      // which is what tells it apart from an ordinary purchase sheet.
      const withoutBill = readUnbilledSheet(wb, categoryChoices);
      const isUnbilled = Boolean(withoutBill && withoutBill.rows.length > 0);
      if (isUnbilled ? !canImportUnbilled : !canImportBilled) {
        setReadError(
          isUnbilled
            ? "That sheet lists goods bought without a bill, which you don't have permission to record."
            : "You can only import sheets of goods bought without a bill, and that sheet isn't one.",
        );
        return;
      }
      if (withoutBill && withoutBill.rows.length > 0) {
        setUnbilled(withoutBill);
        setPurchaseSheet(null);
        setTally(null);
        setRows(withoutBill.rows);
        const skipped = withoutBill.parse.skipped.map((entry) => entry.rowNumber);
        setSkippedRows(skipped);
        keepSheet(withoutBill.rows, { sourceFormat: 'unbilled_sheet', billed: false }, 'identify', file.name, skipped);
        setStep('identify');
        return;
      }
      setUnbilled(null);

      // The shop's own sheet is tried first: it is the format they export
      // deliberately, and its columns are declared rather than guessed at.
      const own = readPurchaseSheet(wb);
      if (own && own.rows.length > 0 && own.columns.missingRequired.length === 0) {
        setPurchaseSheet(own);
        setTally(null);
        setRows(own.rows);
        const skipped = own.parse.skipped.map((entry) => entry.rowNumber);
        setSkippedRows(skipped);
        keepSheet(own.rows, { sourceFormat: 'purchase_sheet', billed: true }, 'identify', file.name, skipped);
        setStep('identify');
        return;
      }
      if (own && own.columns.missingRequired.length > 0) {
        setReadError(
          `That sheet is missing ${own.columns.missingRequired.map((c) => c.label).join(", ")}. ` +
            own.columns.missingRequired.map((c) => c.purpose).join(" "),
        );
        return;
      }
      setPurchaseSheet(null);

      // A Tally purchase register has a fixed layout, so it is read as one
      // rather than put through column mapping: its "Particulars" column
      // means the supplier on a voucher row and the item on the rows under
      // it, which no single column mapping can express.
      const read = looksLikeTallyRegister(wb.sheets[biggest]) ? readTallyRegister(wb.sheets[biggest]) : null;
      if (read && read.rows.length > 0) {
        setTally(read);
        setRows(read.rows);
        const skipped = read.parse.skipped.map((entry) => entry.rowNumber);
        setSkippedRows(skipped);
        keepSheet(
          read.rows,
          {
            sourceFormat: 'tally_purchase_register',
            billed: true,
            period: read.parse.period || undefined,
            sheetOwnerName: read.parse.ownerName || undefined,
          },
          'identify',
          file.name,
          skipped,
        );
        setStep('identify');
        return;
      }
      setTally(null);
      setStep('map');
    } catch {
      setReadError("Couldn't read that file. If it came from Tally, export it again as Excel (.xlsx).");
    } finally {
      setReading(false);
    }
  };

  const changeSheet = (index: number) => {
    if (!workbook) return;
    const hdr = detectHeaderRow(workbook.sheets[index].rows);
    setSheetIndex(index);
    setHeaderRow(hdr);
    setMapping(autoMap(workbook.sheets[index].rows[hdr] ?? []));
  };

  const changeHeaderRow = (oneBased: number) => {
    if (!sheet) return;
    const idx = Math.min(Math.max(oneBased - 1 - sheet.rowOffset, 0), sheet.rows.length - 1);
    setHeaderRow(idx);
    setMapping(autoMap(sheet.rows[idx] ?? []));
  };

  // --- Step 2 → 3: check on the server ------------------------------------------
  const missingRequired = IMPORT_FIELDS.filter(
    (f) => f.required && mapping[f.key] == null && !(f.key === 'quantity'),
  );
  const noPrice = mapping.rate == null && mapping.amount == null;

  /** Everything the server needs besides the rows themselves. */
  const importMeta = (): Partial<PurchaseImportRequest> => ({
    fileName,
    sourceFormat: sheetMeta?.sourceFormat ?? 'mapped_columns',
    billed: sheetMeta?.billed ?? true,
    period: sheetMeta?.period,
    sheetOwnerName: sheetMeta?.sheetOwnerName,
    updateDistributors,
  });

  interface PreviewInputs {
    rows: PurchaseImportRow[];
    categoryMap: Record<string, string>;
    updateDistributors: boolean;
    distributorChoices: Record<string, string>;
    distributorOverwrites: Record<string, DistributorOverwriteField[]>;
    markPaid: PurchaseImportRequest['markPaid'];
  }
  /** Everything the server plans from, with any just-changed part passed in before state catches up. */
  const inputs = (changes: Partial<PreviewInputs> = {}): PreviewInputs => ({
    rows, categoryMap, updateDistributors, distributorChoices, distributorOverwrites,
    markPaid: markPaid ? { paymentMode } : null,
    ...changes,
  });

  /** Check on the server — which, for a saved import, also saves the rows and answers. */
  const runPreview = (changes: Partial<PreviewInputs> = {}, forDraft: string | null = draftId, meta = importMeta()) => {
    // A sheet whose save failed is saved first, so this check is kept with it.
    if (!forDraft && draftSaveError && unsavedSheet.current && !createDraft.isPending) {
      saveSheet((id) => runPreview(changes, id, meta));
      return;
    }
    const body: PurchaseImportRequest = { ...meta, ...inputs(changes), draftId: forDraft ?? undefined };
    previewMutation.mutate(body, {
      onSuccess: (data) => {
        setPreview(data);
        setStep('review');
      },
    });
  };

  const checkRows = () => {
    if (!sheet) return;
    const mapped = mapRows(sheet, { headerRow, mapping, fillDown });
    setRows(mapped.rows);
    setSkippedRows(mapped.skipped);
    const meta: SheetMeta = { sourceFormat: 'mapped_columns', billed: true };
    keepSheet(mapped.rows, meta, 'review', fileName, mapped.skipped, (id) =>
      runPreview({ rows: mapped.rows }, id, { ...importMeta(), ...meta }),
    );
  };

  const setCategoryFor = (name: string, categoryId: string) => {
    const next = { ...categoryMap };
    if (categoryId) next[name.toLowerCase()] = categoryId;
    else delete next[name.toLowerCase()];
    setCategoryMap(next);
    runPreview({ categoryMap: next });
  };

  // --- Step 3 → 4: save -----------------------------------------------------------
  /** All runs so far as one result: the latest outcome per invoice, counts added up. */
  const combine = (runs: PurchaseImportResult[]): PurchaseImportResult => {
    const byKey = new Map<string, PurchaseImportResult['results'][number]>();
    for (const run of runs) for (const r of run.results) byKey.set(r.key, r);
    const results = [...byKey.values()];
    return {
      results,
      created: results.filter((r) => r.status === 'created').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      failed: results.filter((r) => r.status === 'failed').length,
      distributorsUpdated: runs.reduce((n, run) => n + run.distributorsUpdated, 0),
      batchId: runs[runs.length - 1]?.batchId ?? null,
    };
  };
  const sessionResults = useMemo(() => new Map(combine(importRuns).results.map((r) => [r.key, r])), [importRuns]);

  /**
   * Import some invoices — one from its own button, or every ready one —
   * into this file's single import record. The whole sheet is still sent,
   * so the checks that span invoices see all of it.
   */
  const importInvoices = (keys: string[], finish: boolean, forDraft: string | null = draftId) => {
    // Save a sheet that failed to save before importing from it, so the rest
    // of its invoices stay under review afterwards.
    if (!forDraft && draftSaveError && unsavedSheet.current && !createDraft.isPending) {
      saveSheet((id) => importInvoices(keys, finish, id));
      return;
    }
    commitMutation.mutate(
      {
        ...importMeta(),
        ...inputs(),
        invoiceKeys: keys,
        batchId: batchId ?? undefined,
        draftId: forDraft ?? undefined,
      },
      {
        onSuccess: (data) => {
          const runs = [...importRuns, data];
          setImportRuns(runs);
          if (data.batchId) setBatchId(data.batchId);
          if (finish) {
            setResult(combine(runs));
            setStep('done');
          } else {
            // Re-check: the invoice is now on file, and a supplier it created
            // is now the match for that supplier's other invoices.
            runPreview();
          }
        },
        onSettled: () => setImportingKey(null),
      },
    );
  };
  const readyKeys = (preview?.invoices ?? [])
    .filter(
      (i) => !i.errors.length && !i.duplicateOf && !i.possibleDuplicate && !discardedKeys.has(i.key) && sessionResults.get(i.key)?.status !== 'created',
    )
    .map((i) => i.key);
  const doImport = () => {
    setConfirmOpen(false);
    importInvoices(readyKeys, true);
  };
  const importOne = (key: string) => {
    setImportingKey(key);
    importInvoices([key], false);
  };
  const finish = () => {
    setResult(combine(importRuns));
    setStep('done');
  };

  // --- Picking a saved import up again ------------------------------------------------
  /**
   * Everything is restored from the database: the rows as read and as they
   * now stand, the answers given, what was set aside and what was imported.
   * A sheet still being identified opens there (its items come back from the
   * stored answers, at no cost); one under review is checked again on the
   * server, which is cheap, and opens on the review.
   */
  const restore = (d: PurchaseImportDraft) => {
    const decisions = d.decisions ?? {};
    const meta: SheetMeta = {
      sourceFormat: d.sourceFormat as ImportSourceFormat,
      billed: d.billed,
      period: d.period ?? undefined,
      sheetOwnerName: d.sheetOwnerName ?? undefined,
    };
    setDraftId(d.id);
    setWorkbook(null);
    setTally(null);
    setPurchaseSheet(null);
    setUnbilled(null);
    setPreview(null);
    setResult(null);
    setFileName(d.fileName);
    setSheetMeta(meta);
    setSourceRows(d.sourceRows);
    setRows(d.rows);
    setSkippedRows(d.skippedRows);
    setCategoryMap(decisions.categoryMap ?? {});
    setDistributorChoices(decisions.distributorChoices ?? {});
    setDistributorOverwrites(decisions.distributorOverwrites ?? {});
    setUpdateDistributors(decisions.updateDistributors ?? true);
    setMarkPaid(Boolean(decisions.markPaid));
    if (decisions.markPaid) setPaymentMode(decisions.markPaid.paymentMode);
    setDiscardedKeys(new Set(d.discardedKeys));
    setBatchId(d.batchId);
    const done = Object.entries(d.imported ?? {});
    setImportRuns(
      done.length
        ? [{
            results: done.map(([key, v]) => ({
              key, invoiceNumber: v.invoiceNumber, distributorName: v.distributorName, status: 'created' as const, purchaseId: v.purchaseId,
            })),
            created: done.length, skipped: 0, failed: 0, distributorsUpdated: 0, batchId: d.batchId,
          }]
        : [],
    );
    setResumed({ createdAt: d.createdAt, createdByName: d.createdByName });
    const supplier = searchParams.get('supplier');
    const invoice = searchParams.get('invoice');
    setReviewFocus(supplier && invoice ? { supplier, invoiceNumber: invoice } : null);
    if (d.stage === 'identify') {
      setStep('identify');
    } else {
      runPreview(
        {
          rows: d.rows,
          categoryMap: decisions.categoryMap ?? {},
          distributorChoices: decisions.distributorChoices ?? {},
          distributorOverwrites: decisions.distributorOverwrites ?? {},
          updateDistributors: decisions.updateDistributors ?? true,
          markPaid: decisions.markPaid ?? null,
        },
        d.id,
        { fileName: d.fileName, ...meta, updateDistributors: decisions.updateDistributors ?? true },
      );
    }
  };
  useEffect(() => {
    if (draftQuery.data && draftQuery.data.id !== draftId) restore(draftQuery.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftQuery.data]);

  /** Set invoices aside (or bring them back); they stay out of every import. */
  const setAside = (keys: string[], discard: boolean) => {
    if (!draftId) return;
    discardInvoicesMutation.mutate(
      { id: draftId, keys, discard },
      {
        onSuccess: (d) => {
          setDiscardedKeys(new Set(d.discardedKeys));
          // With one copy of a repeated bill out of the way, the other can be imported.
          if (step === 'review') runPreview();
        },
      },
    );
  };
  const discardAll = () => {
    if (!draftId) return;
    discardDraftMutation.mutate(draftId, {
      onSuccess: () => {
        setConfirmDiscardAll(false);
        navigate('/purchases?tab=review');
      },
    });
  };

  // --- Review answers ---------------------------------------------------------------
  const supplierActions: SupplierActions = {
    choose: (sheetKey, choice) => {
      const next = { ...distributorChoices };
      if (choice) next[sheetKey] = choice;
      else delete next[sheetKey];
      setDistributorChoices(next);
      runPreview({ distributorChoices: next });
    },
    replace: (distributorId, field, replace) => {
      const current = new Set(distributorOverwrites[distributorId] ?? []);
      if (replace) current.add(field);
      else current.delete(field);
      const next = { ...distributorOverwrites, [distributorId]: [...current] };
      setDistributorOverwrites(next);
      runPreview({ distributorOverwrites: next });
    },
    add: (supplier) => setAddingSupplier(supplier),
    canAdd: canAddDistributor,
  };
  /** Added through the form: link every invoice from that supplier to it, and check again. */
  const supplierAdded = (distributor: Distributor) => {
    if (!addingSupplier) return;
    const next = { ...distributorChoices, [addingSupplier.sheetKey]: distributor.id };
    setAddingSupplier(null);
    setDistributorChoices(next);
    runPreview({ distributorChoices: next });
  };

  // Several links can land before a check returns, so each builds on the last, not on stale state.
  const choicesRef = useRef(distributorChoices);
  useEffect(() => {
    choicesRef.current = distributorChoices;
  }, [distributorChoices]);
  const linkSuppliers = (links: Record<string, string>) => {
    const next = { ...choicesRef.current, ...links };
    choicesRef.current = next;
    setDistributorChoices(next);
    runPreview({ distributorChoices: next });
  };

  /** Every supplier the sheet names that is not on file, with invoices still to import. */
  const suppliersToAdd = useMemo<SupplierToAdd[]>(() => {
    const out = new Map<string, SupplierToAdd>();
    for (const inv of preview?.invoices ?? []) {
      const d = inv.distributor;
      if (d.matchedId || !d.name || inv.duplicateOf || discardedKeys.has(inv.key)) continue;
      if (sessionResults.get(inv.key)?.status === 'created') continue;
      const entry = out.get(d.sheetKey) ?? { distributor: d, invoices: 0 };
      entry.invoices += 1;
      out.set(d.sheetKey, entry);
    }
    return [...out.values()].sort((a, b) => a.distributor.name.localeCompare(b.distributor.name));
  }, [preview, discardedKeys, sessionResults]);

  /** The item as the sheet words it: lines with the same wording are one product. */
  const itemOf = (row: PurchaseImportRow) => itemNameKey(row.itemName ?? row.modelNumber);

  /**
   * Lines of invoices already on file — imported from this screen or before.
   * Their units are saved, so a later edit or lookup must not change how they
   * read here as if it had reached them.
   */
  const lockedRows = useMemo(() => {
    const locked = new Set<number>();
    for (const inv of preview?.invoices ?? []) {
      if (inv.duplicateOf || sessionResults.get(inv.key)?.status === 'created') {
        for (const n of inv.rowNumbers) locked.add(n);
      }
    }
    return locked;
  }, [preview, sessionResults]);

  /**
   * Invoices with nothing left to decide, by invoice key: imported (now or
   * earlier from this file), already on file, or set aside. The identify step
   * shows them as done instead of offering them for review again.
   */
  const doneInvoices = useMemo(() => {
    const done = new Map<string, DoneInvoice>();
    for (const inv of draftQuery.data?.id === draftId ? draftQuery.data?.invoices ?? [] : []) {
      if (inv.status === 'recorded' && inv.purchaseId) done.set(inv.key, { status: 'recorded', purchaseId: inv.purchaseId });
    }
    for (const inv of preview?.invoices ?? []) {
      if (inv.duplicateOf) done.set(inv.key, { status: 'recorded', purchaseId: inv.duplicateOf.purchaseId });
    }
    for (const key of discardedKeys) done.set(key, { status: 'discarded' });
    for (const [key, r] of sessionResults) {
      if (r.status === 'created') done.set(key, { status: 'imported', purchaseId: r.purchaseId });
    }
    return done;
  }, [draftQuery.data, draftId, preview, discardedKeys, sessionResults]);

  const editItem = (rowNumber: number, patch: ItemPatch) => {
    const target = rows.find((r) => r.rowNumber === rowNumber);
    if (!target) return;
    const key = itemOf(target);
    const next = rows.map((r) =>
      r.rowNumber === rowNumber
        ? { ...r, ...patch.item, ...patch.line }
        : itemOf(r) === key && !lockedRows.has(r.rowNumber)
          ? { ...r, ...patch.item }
          : r,
    );
    setRows(next);
    runPreview({ rows: next });
    // Kept for the next import of the same item, as corrections on the identify step are.
    if (target.itemName) {
      saveCorrections.mutate({
        classifications: [{
          nameKey: key,
          rawName: target.itemName,
          categoryId: patch.item.categoryId ?? null,
          brand: patch.item.brand,
          modelNumber: patch.item.modelNumber,
          color: patch.item.color ?? null,
          attributes: patch.item.attributes,
          isDemoUnit: patch.item.isDemoUnit,
        }],
      });
    }
  };

  /**
   * Look products up on the web and fill the details still blank. One
   * lookup per distinct item, then one re-check for all of them.
   */
  const findDetails = async (rowNumbers: number[]) => {
    const wanted = rows.filter((r) => rowNumbers.includes(r.rowNumber) && r.categoryId && r.brand && r.modelNumber);
    const byItem = new Map<string, PurchaseImportRow>();
    for (const r of wanted) if (!byItem.has(itemOf(r))) byItem.set(itemOf(r), r);
    if (byItem.size === 0) return;
    setFindingRows((set) => new Set([...set, ...rowNumbers]));
    const found = new Map<string, Record<string, string>>();
    const notes: Record<number, string> = {};
    for (const [key, r] of byItem) {
      try {
        const res = await lookupMutation.mutateAsync({
          nameKey: key,
          rawName: r.itemName ?? r.modelNumber,
          brand: r.brand ?? '',
          modelNumber: r.modelNumber,
          categoryId: r.categoryId!,
        });
        found.set(key, res.attributes);
        const message = res.filled.length ? `Found ${res.filled.join(', ')}.` : res.message ?? 'Nothing was found.';
        for (const line of rows) if (itemOf(line) === key && !lockedRows.has(line.rowNumber)) notes[line.rowNumber] = message;
      } catch (error) {
        for (const line of rows) if (itemOf(line) === key && !lockedRows.has(line.rowNumber)) notes[line.rowNumber] = apiError(error);
      }
    }
    // Only blanks are filled: what the sheet or a person said stands.
    const next = rows.map((r) => {
      const add = found.get(itemOf(r));
      if (!add || lockedRows.has(r.rowNumber)) return r;
      const attributes = { ...(r.attributes ?? {}) };
      for (const [name, value] of Object.entries(add)) if (!String(attributes[name] ?? '').trim()) attributes[name] = value;
      return { ...r, attributes };
    });
    setLookupNotes((n) => ({ ...n, ...notes }));
    setFindingRows((set) => new Set([...set].filter((n) => !rowNumbers.includes(n))));
    setRows(next);
    runPreview({ rows: next });
  };

  const reset = () => {
    unsavedSheet.current = null;
    setDraftId(null);
    setSourceRows([]);
    setSheetMeta(null);
    setDiscardedKeys(new Set());
    setResumed(null);
    setDraftSaveError(null);
    setReviewFocus(null);
    navigate('/purchases/import', { replace: true });
    setStep('upload');
    setWorkbook(null);
    setTally(null);
    setPurchaseSheet(null);
    setUnbilled(null);
    setFileName('');
    setPreview(null);
    setResult(null);
    setRows([]);
    setCategoryMap({});
    setDistributorChoices({});
    setDistributorOverwrites({});
    setBatchId(null);
    setImportRuns([]);
    setLookupNotes({});
    previewMutation.reset();
    commitMutation.reset();
  };

  if (allShops) {
    return (
      <div>
        <PageHeader title="Import purchases" backTo="/purchases" />
        <div className="rounded-lg border bg-card p-6 text-sm">
          Switch to a single shop in the header first — imported purchases are added to the shop you're in.
        </div>
      </div>
    );
  }

  return (
    // A type added from any category list on this screen is marked as bought
    // the way this sheet's goods are, so one added during an unbilled import
    // is not hidden from the unbilled workflow.
    <CategoryPurchaseModeContext.Provider value={sheetMeta?.billed === false ? 'unbilled' : 'billed'}>
    <div className="space-y-5">
      <PageHeader
        title="Import purchases"
        description="Bring in purchase invoices from Tally or any Excel sheet."
        backTo="/purchases"
        badge={<Badge tone="primary">Into {shopName ?? 'this shop'}{shopCode ? ` (${shopCode})` : ''}</Badge>}
      />

      <Stepper step={step} tally={readOutright} />

      {routeDraftId && routeDraftId !== draftId && (
        draftQuery.isError ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
            <AlertCircle className="h-4 w-4 text-destructive" />
            <span>{apiError(draftQuery.error)}</span>
            <Link to="/purchases?tab=review" className="text-primary underline">Imports under review</Link>
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded-lg border bg-card p-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Opening the saved import…
          </div>
        )
      )}

      {(step === 'identify' || step === 'review') && (draftId || draftSaveError || createDraft.isPending) && (
        <div
          className={cn(
            'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-4 py-2.5 text-sm',
            draftSaveError ? 'border-warning/40 bg-warning/5' : 'border-success/30 bg-success-muted',
          )}
        >
          {draftSaveError ? (
            <>
              <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
              <span>
                This sheet could not be saved for later ({draftSaveError}). It will be tried again before the next
                check or import; until it is saved, leaving this page loses it.
              </span>
              <Button size="xs" variant="outline" className="ml-auto" onClick={() => saveSheet()}>
                Try again
              </Button>
            </>
          ) : createDraft.isPending ? (
            <>
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> Saving the sheet so it can be continued later…
            </>
          ) : (
            <>
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
              <span>
                Saved. This import stays under <span className="font-medium">Purchases › Under review</span> until every
                invoice is imported or discarded — leave and continue any time, without uploading the sheet again.
                {resumed && (
                  <span className="text-muted-foreground">
                    {' '}Uploaded {formatDateIN(resumed.createdAt.slice(0, 10))}
                    {resumed.createdByName ? ` by ${resumed.createdByName}` : ''}.
                  </span>
                )}
              </span>
              <Button
                size="xs"
                variant="outline"
                className="ml-auto"
                onClick={() => setConfirmDiscardAll(true)}
                disabled={commitMutation.isPending}
              >
                Discard this import
              </Button>
            </>
          )}
        </div>
      )}

      {/* ------------------------------ Upload ------------------------------ */}
      {step === 'upload' && (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <DropZone onFile={loadFile} busy={reading} error={readError} />
          <div className="rounded-lg border bg-card p-5 text-sm">
            <h2 className="text-title mb-2">Exporting from Tally</h2>
            <ol className="list-decimal space-y-1.5 pl-5 text-muted-foreground">
              <li>Open <strong className="text-foreground">Purchase Register</strong> (Display More Reports › Account Books).</li>
              <li>Choose the period, and show it <strong className="text-foreground">item-wise</strong> (detailed) so each product is on its own line.</li>
              <li>Export (Alt+E) as <strong className="text-foreground">Excel</strong>.</li>
            </ol>
            <p className="mt-3 text-muted-foreground">
              Nothing is saved until you review it. Invoices already recorded for a supplier are skipped, so
              importing the same file twice is safe.
            </p>
          </div>
        </div>
      )}

      {/* ------------------------------ Map columns ------------------------------ */}
      {step === 'map' && workbook && sheet && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-end gap-4 rounded-lg border bg-card p-4">
            <div className="flex items-center gap-2 text-sm">
              <FileSpreadsheet className="h-4 w-4 text-primary" />
              <span className="font-medium">{workbook.fileName}</span>
              <span className="text-muted-foreground">· {sheet.rows.slice(headerRow + 1).filter((r) => r.some((c) => c !== '' && c != null)).length} rows</span>
            </div>
            {workbook.sheets.length > 1 && (
              <label className="text-sm">
                <span className="mb-1 block text-xs font-medium text-muted-foreground">Sheet</span>
                <Select value={sheetIndex} onChange={(e) => changeSheet(Number(e.target.value))} className="w-48">
                  {workbook.sheets.map((s, i) => (
                    <option key={s.name} value={i}>{s.name} ({s.rows.length} rows)</option>
                  ))}
                </Select>
              </label>
            )}
            <label className="text-sm">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">Headings are on row</span>
              <Input
                type="number"
                min={1}
                value={sheet.rowOffset + headerRow + 1}
                onChange={(e) => changeHeaderRow(Number(e.target.value) || 1)}
                className="w-24"
              />
            </label>
            <label className="flex items-center gap-2 pb-2 text-sm">
              <input
                type="checkbox"
                checked={fillDown}
                onChange={(e) => setFillDown(e.target.checked)}
                className="h-4 w-4 accent-[hsl(var(--primary))]"
              />
              Fill blank invoice cells from the row above
              <span className="text-xs text-muted-foreground">(Tally prints date and supplier once per invoice)</span>
            </label>
            <Button variant="ghost" size="sm" className="ml-auto" onClick={reset}>Choose another file</Button>
          </div>

          <SheetPeek rows={sheet.rows} headerRow={headerRow} rowOffset={sheet.rowOffset} />

          <div className="rounded-lg border bg-card">
            <div className="border-b px-5 py-3">
              <h2 className="text-title">Match the columns</h2>
              <p className="text-caption">
                Columns with familiar headings are matched for you. Check each one; leave a field as
                “Not in sheet” if the file doesn't have it.
              </p>
            </div>
            <div className="divide-y">
              {(['Invoice', 'Supplier', 'Product', 'Amounts'] as const).map((group) => (
                <div key={group} className="px-5 py-3">
                  <p className="text-overline mb-2">{group}</p>
                  <div className="grid gap-x-6 gap-y-2 md:grid-cols-2">
                    {IMPORT_FIELDS.filter((f) => f.group === group).map((field) => {
                      const col = mapping[field.key];
                      const raw = sampleValue(sheet, headerRow, col);
                      const sample = field.key === 'invoiceDate' && raw ? parseDateCell(Number(raw) || raw) : raw;
                      return (
                        <div key={field.key} className="grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] items-center gap-3">
                          <span className="text-sm" title={field.hint}>
                            {field.label}
                            {field.required && <span className="text-destructive"> *</span>}
                          </span>
                          <div className="min-w-0">
                            <Select
                              value={col ?? ''}
                              onChange={(e) =>
                                setMapping((m) => {
                                  const next = { ...m };
                                  if (e.target.value === '') delete next[field.key as ImportFieldKey];
                                  else next[field.key as ImportFieldKey] = Number(e.target.value);
                                  return next;
                                })
                              }
                              className={cn('h-8 text-sm', field.required && col == null && 'border-destructive')}
                            >
                              <option value="">— Not in sheet —</option>
                              {headers.map((h, i) => (
                                <option key={i} value={i}>
                                  {columnLetter(i + sheet.colOffset)} · {String(h || '(no heading)')}
                                </option>
                              ))}
                            </Select>
                            {sample && <p className="mt-0.5 truncate text-xs text-muted-foreground">e.g. {sample}</p>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t bg-subtle px-5 py-3">
              <div className="text-sm">
                {missingRequired.length > 0 ? (
                  <span className="text-destructive">
                    Still to match: {missingRequired.map((f) => f.label).join(', ')}
                  </span>
                ) : noPrice ? (
                  <span className="text-destructive">Match either the rate or the line amount.</span>
                ) : (
                  <span className="text-muted-foreground">
                    {mapping.quantity == null ? 'No quantity column — every line counts as 1 unit. ' : ''}
                    Ready to check.
                  </span>
                )}
              </div>
              <Button
                onClick={checkRows}
                disabled={missingRequired.length > 0 || noPrice}
                loading={previewMutation.isPending}
              >
                Check rows
              </Button>
            </div>
            {previewMutation.isError && (
              <p className="px-5 pb-3 text-sm text-destructive">{apiError(previewMutation.error)}</p>
            )}
          </div>
        </div>
      )}

      {/* ------------------------------ Review ------------------------------ */}
      {step === 'identify' && sourceRows.length > 0 && (
        <div className="space-y-5">
          {unbilled ? (
            <UnbilledSummary read={unbilled} fileName={fileName} />
          ) : purchaseSheet ? (
            <SheetSummary read={purchaseSheet} fileName={fileName} />
          ) : tally ? (
            <TallySummary read={tally} fileName={fileName} />
          ) : (
            <SavedSheetSummary fileName={fileName} rows={sourceRows} />
          )}
          <ItemIdentifyStep
            itemNames={identifyItemNames}
            modelFromSheet={sheetMeta?.sourceFormat === 'unbilled_sheet'}
            invoices={identifyInvoices}
            done={doneInvoices}
            hsnCodes={itemHsnCodes}
            categoryOptions={categoryOptions}
            onBack={reset}
            continuing={previewMutation.isPending}
            onContinue={({ classifications, focus }) => {
              setReviewFocus(focus ?? null);
              const next = applyClassifications(sourceRows, classifications);
              setRows(next);
              runPreview({ rows: next });
            }}
          />
          {previewMutation.isError && (
            <p className="text-sm text-destructive">{apiError(previewMutation.error)}</p>
          )}
        </div>
      )}

      {step === 'review' && preview && (
        <Review
          preview={preview}
          skippedRows={skippedRows}
          updateDistributors={updateDistributors}
          setUpdateDistributors={(value: boolean) => {
            setUpdateDistributors(value);
            // The preview reports which blanks would be filled, so recheck.
            runPreview({ updateDistributors: value });
          }}
          categoryOptions={categoryOptions}
          categoryMap={categoryMap}
          onCategory={setCategoryFor}
          rechecking={previewMutation.isPending}
          markPaid={markPaid}
          setMarkPaid={setMarkPaid}
          paymentMode={paymentMode}
          setPaymentMode={setPaymentMode}
          onBack={() => (readOutright ? setStep('identify') : workbook ? setStep('map') : navigate('/purchases?tab=review'))}
          backLabel={readOutright ? 'Back to items' : workbook ? 'Back to columns' : 'Back to imports under review'}
          onImport={() => setConfirmOpen(true)}
          importing={commitMutation.isPending && importingKey === null}
          importError={commitMutation.isError ? apiError(commitMutation.error) : null}
          readyCount={readyKeys.length}
          readyValue={(preview.invoices ?? [])
            .filter((i) => readyKeys.includes(i.key))
            .reduce((s, i) => s + i.netAmount, 0)}
          sessionResults={sessionResults}
          onImportOne={importOne}
          importingKey={importingKey}
          onFinish={importRuns.length > 0 ? finish : undefined}
          supplierActions={supplierActions}
          rowByNumber={new Map(rows.map((r) => [r.rowNumber, r]))}
          lineCountOfItem={(rowNumber: number) => {
            const target = rows.find((r) => r.rowNumber === rowNumber);
            return target ? rows.filter((r) => itemOf(r) === itemOf(target) && !lockedRows.has(r.rowNumber)).length : 1;
          }}
          onEditItem={editItem}
          onFindDetails={findDetails}
          findingRows={findingRows}
          lookupNotes={lookupNotes}
          focus={reviewFocus}
          onClearFocus={() => setReviewFocus(null)}
          onFocusInvoice={(next) => {
            setReviewFocus(next);
            window.scrollTo({ top: 0 });
          }}
          suppliersToAdd={suppliersToAdd.length}
          onAddSuppliers={canAddDistributor ? () => setBulkSuppliers(suppliersToAdd) : undefined}
          savedImport={draftId !== null}
          discardedKeys={discardedKeys}
          onSetAside={draftId ? setAside : undefined}
          settingAside={discardInvoicesMutation.isPending}
        />
      )}

      {/* ------------------------------ Done ------------------------------ */}
      {step === 'done' && result && <Done result={result} onAgain={reset} />}

      {addingSupplier && (
        <AddDistributorDialog
          prefill={{
            companyName: addingSupplier.name,
            contactPerson: addingSupplier.name,
            gstNumber: addingSupplier.gstNumber ?? '',
            panNumber: addingSupplier.sheetDetails.panNumber,
            phone: addingSupplier.sheetDetails.phone.replace(/\D/g, '').slice(-10),
            addressLine1: addingSupplier.sheetDetails.address,
            city: addingSupplier.sheetDetails.city || guessCityFromAddress(addingSupplier.sheetDetails.address),
            state: addingSupplier.sheetDetails.state,
            pincode: addingSupplier.sheetDetails.pincode.replace(/\D/g, '').slice(0, 6),
          }}
          note={
            <>
              Filled in from the sheet — check it and add what is missing. Saving runs the usual checks: a GSTIN,
              PAN or phone already on file is refused, and a similar name is pointed out. Once saved, every invoice
              from <span className="font-medium text-foreground">{addingSupplier.name}</span> in this sheet is linked to it.
            </>
          }
          onCreated={supplierAdded}
          onClose={() => setAddingSupplier(null)}
        />
      )}

      {bulkSuppliers && (
        <ImportSuppliersDialog
          suppliers={bulkSuppliers}
          onLink={(sheetKey, distributorId) => linkSuppliers({ [sheetKey]: distributorId })}
          onAdded={linkSuppliers}
          onClose={() => setBulkSuppliers(null)}
        />
      )}

      <ConfirmDialog
        isOpen={confirmOpen}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={doImport}
        title="Import purchases?"
        message={
          preview
            ? `${readyKeys.length} invoice(s) with ${preview.invoices
                .filter((i) => readyKeys.includes(i.key))
                .reduce((s, i) => s + i.unitCount, 0)} unit(s) will be added to ${shopName ?? 'this shop'}` +
              (markPaid ? ', marked as paid.' : ', with the full amount still owed.') +
              ' Invoices with problems are left out.'
            : ''
        }
        confirmText="Import"
        loading={commitMutation.isPending}
      />

      <ConfirmDialog
        isOpen={confirmDiscardAll}
        onCancel={() => setConfirmDiscardAll(false)}
        onConfirm={discardAll}
        title="Discard this import?"
        message={
          'Invoices not yet imported from this sheet are dropped and leave the "Under review" list. ' +
          'Invoices already imported stay in your purchases. To bring the rest in later you would upload the sheet again.'
        }
        confirmText="Discard"
        loading={discardDraftMutation.isPending}
      />
    </div>
    </CategoryPurchaseModeContext.Provider>
  );
}

// ---------------------------------------------------------------------------

function Stepper({ step, tally }: { step: Step; tally: boolean }) {
  const steps: Array<{ key: Step; label: string }> = [
    { key: 'upload', label: 'Upload' },
    // A Tally register needs no column matching; its items need identifying.
    tally ? { key: 'identify', label: 'Identify items' } : { key: 'map', label: 'Match columns' },
    { key: 'review', label: 'Review' },
    { key: 'done', label: 'Done' },
  ];
  const at = steps.findIndex((s) => s.key === step);
  return (
    <ol className="flex flex-wrap items-center gap-2 text-sm">
      {steps.map((s, i) => (
        <li key={s.key} className="flex items-center gap-2">
          <span
            className={cn(
              'flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold',
              i < at && 'bg-primary text-primary-foreground',
              i === at && 'bg-primary-muted text-primary ring-1 ring-primary',
              i > at && 'bg-muted text-muted-foreground',
            )}
          >
            {i + 1}
          </span>
          <span className={cn(i === at ? 'font-semibold' : 'text-muted-foreground')}>{s.label}</span>
          {i < steps.length - 1 && <span className="mx-1 h-px w-6 bg-border" aria-hidden />}
        </li>
      ))}
    </ol>
  );
}

function DropZone({ onFile, busy, error }: { onFile: (f: File) => void; busy: boolean; error: string | null }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={() => input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const f = e.dataTransfer.files?.[0];
          if (f) onFile(f);
        }}
        className={cn(
          'flex w-full flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed bg-card px-6 py-16 text-center transition-colors',
          over ? 'border-primary bg-primary-muted' : 'border-border-strong hover:border-primary',
        )}
      >
        {busy ? <Loader2 className="h-8 w-8 animate-spin text-primary" /> : <Upload className="h-8 w-8 text-primary" />}
        <span className="text-base font-semibold">{busy ? 'Reading the file…' : 'Drop the Excel file here, or click to choose'}</span>
        <span className="text-sm text-muted-foreground">.xlsx, .xls or .csv — up to 30 MB</span>
      </button>
      <input
        ref={input}
        type="file"
        accept=".xlsx,.xls,.csv"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
          e.target.value = '';
        }}
      />
      {error && (
        <p className="mt-2 flex items-center gap-1.5 text-sm text-destructive">
          <AlertCircle className="h-4 w-4" /> {error}
        </p>
      )}
    </div>
  );
}

/** The first few rows around the heading row, so the person can see what they're mapping. */
function SheetPeek({ rows, headerRow, rowOffset }: { rows: unknown[][]; headerRow: number; rowOffset: number }) {
  const start = Math.max(0, headerRow - 1);
  const slice = rows.slice(start, headerRow + 6);
  const width = Math.min(Math.max(...slice.map((r) => r.length), 0), 30);
  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full text-xs">
        <tbody>
          {slice.map((row, i) => {
            const rowIndex = start + i;
            const isHeader = rowIndex === headerRow;
            return (
              <tr key={rowIndex} className={cn('border-b last:border-0', isHeader && 'bg-primary-muted font-semibold')}>
                <td className="w-10 bg-subtle px-2 py-1.5 text-right font-mono text-muted-foreground">{rowOffset + rowIndex + 1}</td>
                {Array.from({ length: width }, (_, c) => (
                  <td key={c} className="max-w-[12rem] truncate whitespace-nowrap px-2 py-1.5">
                    {String(row[c] ?? '')}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Review(props: {
  preview: PurchaseImportPreview;
  skippedRows: number[];
  /** Where Back goes: a Tally register has no column-matching step. */
  backLabel: string;
  updateDistributors: boolean;
  setUpdateDistributors: (value: boolean) => void;
  categoryOptions: Array<{ id: string; label: string }>;
  categoryMap: Record<string, string>;
  onCategory: (name: string, id: string) => void;
  rechecking: boolean;
  markPaid: boolean;
  setMarkPaid: (v: boolean) => void;
  paymentMode: 'cash' | 'upi' | 'bank_transfer' | 'cheque';
  setPaymentMode: (v: 'cash' | 'upi' | 'bank_transfer' | 'cheque') => void;
  onBack: () => void;
  onImport: () => void;
  importing: boolean;
  importError: string | null;
  /** Ready invoices not yet imported from this file, and what they come to. */
  readyCount: number;
  readyValue: number;
  /** Outcomes of imports already made from this file, by invoice. */
  sessionResults: Map<string, PurchaseImportResult['results'][number]>;
  onImportOne: (key: string) => void;
  importingKey: string | null;
  /** Shown once something has been imported: go to the summary. */
  onFinish?: () => void;
  supplierActions: SupplierActions;
  rowByNumber: Map<number, PurchaseImportRow>;
  lineCountOfItem: (rowNumber: number) => number;
  onEditItem: (rowNumber: number, patch: ItemPatch) => void;
  onFindDetails: (rowNumbers: number[]) => void;
  findingRows: Set<number>;
  lookupNotes: Record<number, string>;
  /** Show only this invoice — the one picked on the identify step. */
  focus: { supplier: string; invoiceNumber: string } | null;
  onClearFocus: () => void;
  onFocusInvoice: (focus: { supplier: string; invoiceNumber: string }) => void;
  /** Suppliers named by the sheet that are not on file, and how to add them all at once. */
  suppliersToAdd: number;
  onAddSuppliers?: () => void;
  /** Kept in the database ("Under review"), not just on this page. */
  savedImport: boolean;
  /** Invoices set aside, and how to set them aside (only for a saved import). */
  discardedKeys: Set<string>;
  onSetAside?: (keys: string[], discard: boolean) => void;
  settingAside: boolean;
}) {
  const { preview } = props;
  const navigate = useNavigate();
  const invoicesPerSupplier = useMemo(() => {
    const counts = new Map<string, number>();
    for (const inv of preview.invoices) counts.set(inv.distributor.sheetKey, (counts.get(inv.distributor.sheetKey) ?? 0) + 1);
    return counts;
  }, [preview.invoices]);
  const definitionsFor = (categoryId: string | null) =>
    categoryId ? preview.categoryAttributes[categoryId] : undefined;
  const [filter, setFilter] = useState<InvoiceFilter>('all');
  const [page, setPage] = useState(0);
  // Invoices show their items by default: what is about to be saved is the
  // whole point of this screen, and a click per invoice to see it meant
  // most were never looked at. The set now holds the ones collapsed.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const isFocused = (inv: PurchaseImportPreviewInvoice) =>
    !!props.focus &&
    inv.distributor.name.trim().toLowerCase() === props.focus.supplier.trim().toLowerCase() &&
    inv.invoiceNumber.trim().toLowerCase() === props.focus.invoiceNumber.trim().toLowerCase();
  const aside = (inv: PurchaseImportPreviewInvoice) => props.discardedKeys.has(inv.key);
  const filtered = props.focus ? preview.invoices.filter(isFocused) : preview.invoices.filter((inv) =>
    filter === 'ready'
      ? !inv.errors.length && !inv.duplicateOf && !inv.possibleDuplicate && !aside(inv)
      : filter === 'problems'
        ? inv.errors.length > 0 && !inv.duplicateOf && !aside(inv)
        : filter === 'duplicates'
          ? !!inv.duplicateOf
          : filter === 'possible'
            ? !!inv.possibleDuplicate && !aside(inv)
          : filter === 'discarded'
            ? aside(inv)
            : true,
  );
  const asideCount = preview.invoices.filter(aside).length;
  const possibleCount = preview.invoices.filter((i) => i.possibleDuplicate && !aside(i)).length;
  /** On file before this sheet was imported from: not the ones this very sheet brought in. */
  const recordedBefore = preview.invoices.filter((i) => i.duplicateOf && props.sessionResults.get(i.key)?.status !== 'created');
  const recordedDiffering = recordedBefore.filter((i) => i.duplicateOf!.differs.length > 0).length;

  /**
   * The panels above the list speak for what is on screen: the whole sheet,
   * or — when one invoice was opened on its own — just that invoice. Asking
   * for categories of products on other bills there only confuses.
   */
  const inScope = props.focus ? filtered : preview.invoices;

  /**
   * One invoice opened on its own is imported on its own: its button replaces
   * "Import all", at the top and at the foot of the page.
   */
  const focused = props.focus ? filtered[0] ?? null : null;
  const focusedResult = focused ? props.sessionResults.get(focused.key) : undefined;
  const justImported = focusedResult?.status === 'created';
  const focusedState = !focused
    ? null
    : justImported
      ? { ready: false, note: 'Imported.' }
      : aside(focused)
        ? { ready: false, note: 'Discarded — restore it to import it.' }
        : focused.duplicateOf
          ? { ready: false, note: 'Already recorded in your purchases — it can’t be imported again.' }
          : focused.errors.length > 0
            ? { ready: false, note: `Fix ${focused.errors.length === 1 ? 'the problem' : `the ${focused.errors.length} problems`} shown on the invoice to import it.` }
            : { ready: true, note: focused.possibleDuplicate ? 'It may already be on file — compare it with the recorded invoice first.' : '' };
  const focusedImport = focused && focusedState && !justImported && (
    <span className="flex flex-wrap items-center gap-2">
      <Button
        onClick={() => props.onImportOne(focused.key)}
        disabled={!focusedState.ready || props.rechecking || props.importingKey !== null || props.importing}
        loading={props.importingKey === focused.key}
      >
        Import this invoice · {formatINR(focused.netAmount)}
      </Button>
      {focusedState.note && <span className="text-xs text-muted-foreground">{focusedState.note}</span>}
    </span>
  );
  /** The next invoice still waiting, after this one (wrapping round), to carry on with. */
  const nextUp = (() => {
    if (!focused) return null;
    const waiting = (i: PurchaseImportPreviewInvoice) =>
      i.key !== focused.key && !i.duplicateOf && !aside(i) && props.sessionResults.get(i.key)?.status !== 'created';
    const at = preview.invoices.findIndex((i) => i.key === focused.key);
    return preview.invoices.slice(at + 1).find(waiting) ?? preview.invoices.find(waiting) ?? null;
  })();
  const openInPurchases = () => {
    if (!focused) return;
    // Searching by invoice number lifts the list's 30-day window, so an April bill shows too.
    const params = new URLSearchParams({ search: focused.invoiceNumber });
    if (focused.distributor.matchedId) params.set('distributorId', focused.distributor.matchedId);
    navigate(`/purchases?${params.toString()}`);
  };
  const importedBanner = focused && justImported && (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success/40 bg-success-muted px-4 py-3 text-sm">
      <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
      <span className="mr-auto">
        <span className="font-semibold">
          Invoice {focused.invoiceNumber} from {focused.distributor.matchedName ?? focused.distributor.name} is now in your purchases
        </span>{' '}
        — {focused.unitCount} unit{focused.unitCount === 1 ? '' : 's'} in stock, {formatINR(focused.netAmount)}.
      </span>
      <Button size="sm" onClick={openInPurchases}>Open in Purchases</Button>
      <Button size="sm" variant="outline" onClick={() => navigate(`/products?${new URLSearchParams({ searchText: focused.invoiceNumber, rootCategoryId: 'all' })}`)}>
        See its products
      </Button>
      {nextUp && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => props.onFocusInvoice({ supplier: nextUp.distributor.name, invoiceNumber: nextUp.invoiceNumber })}
        >
          Next invoice: {nextUp.invoiceNumber} ({nextUp.distributor.matchedName ?? nextUp.distributor.name}) →
        </Button>
      )}
      {props.savedImport && (
        <Button size="sm" variant="outline" onClick={() => navigate('/purchases?tab=review')}>
          All imports under review
        </Button>
      )}
    </div>
  );
  const scopeLabel = props.focus ? 'this invoice' : 'this sheet';
  const demoUnits = props.focus
    ? inScope.reduce((n, inv) => n + inv.items.filter((it) => it.isDemoUnit).reduce((q, it) => q + it.quantity, 0), 0)
    : preview.summary.demoUnits;
  const suppliersInScope = new Set(inScope.map((inv) => inv.distributor.matchedId).filter(Boolean));
  const distributorUpdates = props.focus
    ? preview.distributorUpdates.filter((u) => suppliersInScope.has(u.distributorId))
    : preview.distributorUpdates;
  const unknownCategories = useMemo(() => {
    if (!props.focus) return preview.unknownCategories;
    // The same grouping the server uses: the sheet's product type, else the item name.
    const byKey = new Map<string, { name: string; rows: number }>();
    for (const inv of inScope) {
      for (const it of inv.items) {
        if (it.categoryId) continue;
        // The same label the server uses: product type, else the sheet's own wording of the item.
        const name = it.categoryName || props.rowByNumber.get(it.rowNumber)?.itemName?.trim() || it.modelNumber;
        const key = name.trim().toLowerCase();
        const entry = byKey.get(key) ?? { name, rows: 0 };
        entry.rows += 1;
        byKey.set(key, entry);
      }
    }
    return [...byKey.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, props.focus]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const shown = props.focus ? filtered : filtered.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  const readyValue = props.readyValue;

  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className="space-y-5">
      {importedBanner}
      {/* The sheet belongs to one shop. Importing it into another is the
          easiest mistake here, and the slowest to undo. */}
      {preview.shopCheck && !preview.shopCheck.matches && (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
          <div className="text-sm">
            <p className="font-medium">This sheet may be for a different shop</p>
            <p className="mt-1 text-muted-foreground">
              It was exported for{" "}
              <span className="font-medium text-foreground">
                {preview.shopCheck.consigneeNames.join(", ") || preview.shopCheck.sheetOwnerName}
              </span>
              , but you are importing into{" "}
              <span className="font-medium text-foreground">{preview.shop.name}</span>. Switch shops in the header
              if that is wrong — these purchases and their stock go to the shop you are in.
            </p>
          </div>
        </div>
      )}

      {demoUnits > 0 && (
        <div className="flex items-start gap-3 rounded-lg border border-border bg-muted/30 p-4 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <p>
            <span className="font-medium">{demoUnits} display piece
            {demoUnits === 1 ? "" : "s"}</span> in {scopeLabel}. They will be brought in as stock and
            marked as display units, so they are not sold as new.
          </p>
        </div>
      )}

      {/* Whole-sheet totals: beside a single invoice they would only mislead. */}
      {!props.focus && props.suppliersToAdd > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/50 bg-warning/5 px-4 py-3 text-sm">
          <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
          <span className="mr-auto">
            <span className="font-semibold">
              {props.suppliersToAdd} supplier{props.suppliersToAdd === 1 ? ' is' : 's are'} not on file
            </span>{' '}
            — their invoices can’t be imported until they are added or linked to a supplier you already have.
          </span>
          {props.onAddSuppliers ? (
            <Button onClick={props.onAddSuppliers} disabled={props.rechecking}>
              Add new distributors ({props.suppliersToAdd})
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">You can’t add distributors — ask someone who can.</span>
          )}
        </div>
      )}

      {!props.focus && recordedBefore.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/50 bg-warning/5 px-4 py-3 text-sm">
          <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
          <span className="mr-auto min-w-0 flex-1 basis-80">
            <span className="font-semibold">
              {recordedBefore.length} invoice{recordedBefore.length === 1 ? ' in this sheet is' : 's in this sheet are'} already recorded
            </span>{' '}
            — {recordedBefore.length === 1 ? 'it' : 'they'} won’t be imported again, and nothing on file is changed.
            {recordedDiffering > 0 && (
              <span className="font-medium"> {recordedDiffering} {recordedDiffering === 1 ? 'differs' : 'differ'} from what is recorded.</span>
            )}
          </span>
          <Button
            variant="outline"
            onClick={() => {
              setFilter('duplicates');
              setPage(0);
            }}
          >
            Show {recordedBefore.length === 1 ? 'it' : 'them'}
          </Button>
        </div>
      )}

      {!props.focus && (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Invoices found" value={preview.summary.invoices} />
        <StatCard label="Ready to import" value={preview.summary.ready} tone="success" />
        <StatCard label="Units (products)" value={preview.summary.units} />
        <StatCard label="Suppliers to add" value={preview.summary.newDistributors} tone={preview.summary.newDistributors ? 'warning' : 'default'} />
        <StatCard label="Already recorded" value={preview.summary.duplicates} />
        <StatCard label="With problems" value={preview.summary.withErrors} tone={preview.summary.withErrors ? 'destructive' : 'default'} />
      </div>
      )}

      {/* Suppliers already on file whose blanks this sheet can fill. */}
      <div className="rounded-lg border border-border bg-card px-5 py-4">
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            checked={props.updateDistributors}
            onChange={(event) => props.setUpdateDistributors(event.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-border"
          />
          <span>
            <span className="font-medium">Fill in missing supplier details from this sheet</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              Suppliers are matched on GSTIN first, then name. Only blank fields are filled — anything already
              entered is left exactly as it is.
            </span>
          </span>
        </label>
        {distributorUpdates.length > 0 && (
          <ul className="mt-3 space-y-1.5 border-t border-border pt-3 text-sm">
            {distributorUpdates.map((update) => (
              <li key={update.distributorId}>
                <span className="font-medium">{update.name}</span>
                <span className="text-muted-foreground">
                  {' '}— {update.fields.map((f) => (f.replace ? `${f.label} (replaced, as you chose)` : f.label)).join(", ")}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          Where the sheet and a supplier on file disagree, each invoice shows the difference so you can choose
          whether the record changes.
        </p>
        {props.updateDistributors && distributorUpdates.length === 0 && (
          <p className="mt-2 border-t border-border pt-3 text-xs text-muted-foreground">
            No supplier on file has a blank {scopeLabel} can fill.
          </p>
        )}
      </div>

      {unknownCategories.length > 0 && (
        <div className="rounded-lg border border-warning/30 bg-card">
          <div className="border-b px-5 py-3">
            <h2 className="text-title flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-warning" /> Choose a category for these product types
            </h2>
            <p className="text-caption">
              They don't match any of your categories by name. Pick the right one; the rows are re-checked straight away.
            </p>
          </div>
          <div className="divide-y">
            {unknownCategories.map((u) => (
              <div key={u.name || '(blank)'} className="flex flex-wrap items-center gap-3 px-5 py-2.5">
                <span className="min-w-[12rem] text-sm font-medium">
                  {u.name || <em className="text-muted-foreground">No product type given</em>}
                </span>
                <span className="text-xs text-muted-foreground">{u.rows} row{u.rows === 1 ? '' : 's'}</span>
                <CategorySelect
                  value={props.categoryMap[u.name.toLowerCase()] ?? null}
                  onChange={(categoryId) => props.onCategory(u.name, categoryId ?? '')}
                  options={props.categoryOptions}
                  allowCreate
                  className="ml-auto h-8 w-full max-w-sm text-sm"
                  disabled={props.rechecking}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-2.5">
          {props.focus ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>
                Showing invoice <span className="font-mono font-medium">{props.focus.invoiceNumber}</span> from{' '}
                <span className="font-semibold">{props.focus.supplier}</span> on its own
                {filtered.length === 0 && ' — it is not in the checked sheet'}.
              </span>
              <Button size="xs" variant="outline" onClick={props.onClearFocus}>
                Show all {preview.invoices.length} invoice{preview.invoices.length === 1 ? '' : 's'}
              </Button>
              {focusedImport}
            </div>
          ) : (
          <Tabs
            aria-label="Filter invoices"
            size="sm"
            value={filter}
            onChange={(v) => {
              setFilter(v);
              setPage(0);
            }}
            items={[
              { value: 'all', label: 'All', count: preview.invoices.length },
              {
                value: 'ready',
                label: 'Ready',
                count: preview.invoices.filter((i) => !i.errors.length && !i.duplicateOf && !i.possibleDuplicate && !aside(i)).length,
              },
              {
                value: 'problems',
                label: 'Problems',
                count: preview.invoices.filter((i) => i.errors.length > 0 && !i.duplicateOf && !aside(i)).length,
              },
              { value: 'duplicates', label: 'Already recorded', count: preview.summary.duplicates },
              ...(possibleCount > 0 ? [{ value: 'possible' as const, label: 'Possible duplicates', count: possibleCount }] : []),
              ...(asideCount > 0 ? [{ value: 'discarded' as const, label: 'Discarded', count: asideCount }] : []),
            ]}
          />
          )}
          {props.rechecking && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Re-checking…
            </span>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-subtle text-left text-xs text-muted-foreground">
                <th className="w-8 px-3 py-2" />
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Invoice</th>
                <th className="px-3 py-2 font-medium">Supplier</th>
                <th className="px-3 py-2 text-right font-medium">Units</th>
                <th className="px-3 py-2 text-right font-medium">Net amount</th>
                <th className="px-3 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((inv) => (
                <InvoiceRow
                  key={inv.key}
                  inv={inv}
                  open={!collapsed.has(inv.key)}
                  onToggle={() => toggle(inv.key)}
                  ctx={{
                    sessionResult: props.sessionResults.get(inv.key),
                    importing: props.importingKey === inv.key,
                    busy: props.importing || props.importingKey !== null || props.rechecking,
                    invoicesFromSupplier: invoicesPerSupplier.get(inv.distributor.sheetKey) ?? 1,
                    supplierActions: props.supplierActions,
                    definitionsFor,
                    categoryOptions: props.categoryOptions,
                    rowByNumber: props.rowByNumber,
                    lineCountOfItem: props.lineCountOfItem,
                    onEditItem: props.onEditItem,
                    onFindDetails: props.onFindDetails,
                    findingRows: props.findingRows,
                    lookupNotes: props.lookupNotes,
                    onImport: () => props.onImportOne(inv.key),
                    discarded: aside(inv),
                    onSetAside: props.onSetAside ? (discard: boolean) => props.onSetAside!([inv.key], discard) : undefined,
                    settingAside: props.settingAside,
                  }}
                />
              ))}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-muted-foreground">Nothing here.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {pages > 1 && !props.focus && (
          <div className="flex items-center justify-end gap-2 border-t px-4 py-2 text-sm">
            <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
            <span className="text-muted-foreground">Page {page + 1} of {pages}</span>
            <Button variant="outline" size="sm" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        )}
      </div>

      {props.skippedRows.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Left out {props.skippedRows.length} blank or total line{props.skippedRows.length === 1 ? '' : 's'}
          {props.skippedRows.length <= 12 ? ` (rows ${props.skippedRows.join(', ')})` : ''}.
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card px-5 py-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={props.markPaid}
              onChange={(e) => props.setMarkPaid(e.target.checked)}
              className="h-4 w-4 accent-[hsl(var(--primary))]"
            />
            {focused ? 'This invoice is already paid' : 'These invoices are already paid'}
          </label>
          {props.markPaid && (
            <Select
              value={props.paymentMode}
              onChange={(e) => props.setPaymentMode(e.target.value as typeof props.paymentMode)}
              className="h-8 w-40 text-sm"
            >
              <option value="bank_transfer">Bank transfer</option>
              <option value="cheque">Cheque</option>
              <option value="upi">UPI</option>
              <option value="cash">Cash</option>
            </Select>
          )}
          {!props.markPaid && <span className="text-xs text-muted-foreground">Otherwise the full amount shows as owed to each supplier.</span>}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={props.onBack}>{props.backLabel}</Button>
          {props.onFinish && (
            <Button variant="outline" onClick={props.onFinish} disabled={props.importingKey !== null}>
              Finish ({props.sessionResults.size} done)
            </Button>
          )}
          {focused ? (
            justImported ? (
              <span className="flex items-center gap-2">
                <span className="flex items-center gap-1 text-sm font-medium text-success">
                  <CheckCircle2 className="h-4 w-4" /> Imported
                </span>
                <Button onClick={openInPurchases}>Open in Purchases</Button>
              </span>
            ) : (
              focusedImport
            )
          ) : (
          <Button
            onClick={props.onImport}
            disabled={props.readyCount === 0 || props.rechecking || props.importingKey !== null}
            loading={props.importing}
          >
            Import all {props.readyCount} ready invoice{props.readyCount === 1 ? '' : 's'} · {formatINR(readyValue)}
          </Button>
          )}
        </div>
        {props.importError && <p className="w-full text-sm text-destructive">{props.importError}</p>}
      </div>
    </div>
  );
}

interface InvoiceRowContext {
  sessionResult?: PurchaseImportResult['results'][number];
  importing: boolean;
  /** Something is importing or re-checking: decisions wait for it. */
  busy: boolean;
  invoicesFromSupplier: number;
  supplierActions: SupplierActions;
  definitionsFor: (categoryId: string | null) => ImportAttributeDefinition[] | undefined;
  categoryOptions: Array<{ id: string; label: string }>;
  rowByNumber: Map<number, PurchaseImportRow>;
  lineCountOfItem: (rowNumber: number) => number;
  onEditItem: (rowNumber: number, patch: ItemPatch) => void;
  onFindDetails: (rowNumbers: number[]) => void;
  findingRows: Set<number>;
  lookupNotes: Record<number, string>;
  onImport: () => void;
  /** Set aside by the person: never imported, kept off the "Under review" list. */
  discarded: boolean;
  onSetAside?: (discard: boolean) => void;
  settingAside: boolean;
}

/**
 * One invoice, complete in itself: who it is from and what to decide about
 * them, every product with all the details its type asks for, and its own
 * Import button — so each bill can be checked and brought in on its own.
 */
function InvoiceRow({
  inv,
  open,
  onToggle,
  ctx,
}: {
  inv: PurchaseImportPreviewInvoice;
  open: boolean;
  onToggle: () => void;
  ctx: InvoiceRowContext;
}) {
  const [editingRow, setEditingRow] = useState<number | null>(null);
  const imported = ctx.sessionResult?.status === 'created' ? ctx.sessionResult : null;
  const failedNow = ctx.sessionResult?.status === 'failed' ? ctx.sessionResult : null;
  const ready = !inv.errors.length && !inv.duplicateOf && !imported && !ctx.discarded;
  // Not for a bill this very sheet brought in.
  const recorded = imported || ctx.discarded ? null : inv.duplicateOf ?? inv.possibleDuplicate;
  const status = imported ? (
    <Badge tone="success" dot>Imported</Badge>
  ) : ctx.discarded ? (
    <Badge tone="neutral">Discarded</Badge>
  ) : inv.duplicateOf ? (
    <Badge tone={inv.duplicateOf.differs.length ? 'warning' : 'neutral'}>
      Already recorded{inv.duplicateOf.differs.length ? ' · differs' : ''}
    </Badge>
  ) : inv.errors.length > 0 ? (
    <Badge tone="danger" dot>{inv.errors.length} problem{inv.errors.length === 1 ? '' : 's'}</Badge>
  ) : inv.possibleDuplicate ? (
    <Badge tone="warning" dot>Possible duplicate</Badge>
  ) : (
    <Badge tone="success" dot>Ready{inv.warnings.length ? ` · ${inv.warnings.length} note${inv.warnings.length === 1 ? '' : 's'}` : ''}</Badge>
  );
  // A rail in the status colour runs down the invoice and its items, so it is
  // plain where one invoice ends and the next begins.
  const rail = imported
    ? 'border-l-success'
    : inv.duplicateOf || ctx.discarded
      ? 'border-l-muted-foreground/40'
      : inv.errors.length > 0
        ? 'border-l-destructive'
        : inv.possibleDuplicate
          ? 'border-l-warning'
          : 'border-l-success';
  const purchaseId = imported?.purchaseId ?? inv.duplicateOf?.purchaseId;
  const lacking = inv.items.filter((it) => it.missingAttributes.length > 0 && it.categoryId && it.brand && it.modelNumber);
  const finding = inv.items.some((it) => ctx.findingRows.has(it.rowNumber));
  return (
    <>
      <tr className={cn('cursor-pointer border-b hover:bg-subtle', open && 'bg-muted hover:bg-muted')} onClick={onToggle}>
        <td className={cn('border-l-4 px-3 py-2 text-muted-foreground', rail)}>
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </td>
        <td className="whitespace-nowrap px-3 py-2">{/^\d{4}-\d{2}-\d{2}$/.test(inv.invoiceDate) ? formatDateIN(inv.invoiceDate) : inv.invoiceDate || '—'}</td>
        <td className="px-3 py-2 font-mono text-xs">
          {inv.invoiceNumber || '—'}
          {inv.voucherNumber && (
            <span className="mt-0.5 block font-sans text-[11px] text-muted-foreground">
              bill {inv.voucherNumber}
            </span>
          )}
        </td>
        <td className="px-3 py-2">
          <span className="font-semibold">{inv.distributor.name || '—'}</span>{' '}
          {inv.distributor.matchedId ? (
            inv.distributor.matchedName !== inv.distributor.name && (
              <span className="text-xs text-muted-foreground">→ {inv.distributor.matchedName}</span>
            )
          ) : (
            inv.distributor.name && (
              <Badge tone={inv.distributor.lookAlikes.length ? 'warning' : 'info'} className="ml-1">
                {inv.distributor.lookAlikes.length ? 'New?' : 'New'}
              </Badge>
            )
          )}
        </td>
        <td className="px-3 py-2 text-right font-mono">{inv.unitCount}</td>
        <td className="px-3 py-2 text-right font-mono">{formatINR(inv.netAmount)}</td>
        <td className="px-3 py-2">
          <span className="flex flex-wrap items-center gap-2">
            {status}
            {ready && !inv.possibleDuplicate && (
              <Button
                size="xs"
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.onImport();
                }}
                loading={ctx.importing}
                disabled={ctx.busy}
              >
                Import
              </Button>
            )}
            {purchaseId && (
              <Link
                to={`/purchases/${purchaseId}`}
                onClick={(e) => e.stopPropagation()}
                className="text-xs text-primary underline"
              >
                View
              </Link>
            )}
            {ctx.discarded && ctx.onSetAside && (
              <button
                type="button"
                className="text-xs text-primary underline"
                disabled={ctx.settingAside}
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.onSetAside!(false);
                }}
              >
                Restore
              </button>
            )}
          </span>
        </td>
      </tr>
      {open && (
        <tr className="border-b">
          <td className={cn('border-l-4', rail)} />
          <td colSpan={6} className="px-3 pb-4 pt-2">
            {!imported && !inv.duplicateOf && !ctx.discarded && (
              <SupplierPanel
                inv={inv}
                invoicesFromSupplier={ctx.invoicesFromSupplier}
                actions={ctx.supplierActions}
                busy={ctx.busy}
              />
            )}
            {recorded && (
              <RecordedInvoiceNotice
                className="mb-3"
                recorded={recorded}
                possible={inv.duplicateOf ? undefined : inv.possibleDuplicate!.why}
                entered={{
                  heading: 'On this sheet',
                  supplier: inv.distributor.matchedName ?? inv.distributor.name,
                  invoiceNumber: inv.invoiceNumber,
                  invoiceDate: inv.invoiceDate,
                  netAmount: inv.netAmount,
                  unitCount: inv.unitCount,
                  items: inv.items.map((it) => ({ name: `${it.brand} ${it.modelNumber}`.trim(), quantity: it.quantity, price: it.rate })),
                }}
              >
                {inv.duplicateOf ? (
                  <>
                    It won’t be imported, and the recorded invoice is left as it is.
                    {recorded.differs.length > 0
                      ? ` The ${recorded.differs.map((d) => (d === 'units' ? 'number of units' : d)).join(' and ')} on this sheet ${recorded.differs.length === 1 ? 'is' : 'are'} different — if the sheet is right, correct the recorded invoice.`
                      : ' The date, total and number of units are the same.'}
                  </>
                ) : (
                  'Compare the two. If they are different bills, import this one with its own button; “Import all” leaves it out.'
                )}
              </RecordedInvoiceNotice>
            )}
            {failedNow && <p className="mb-2 text-sm text-destructive">Import failed: {failedNow.message}</p>}
            {inv.errors.length > 0 && !inv.duplicateOf && (
              <ul className="mb-2 space-y-0.5 text-sm text-destructive">
                {inv.errors.map((e) => <li key={e}>• {e}</li>)}
              </ul>
            )}
            {inv.warnings.length > 0 && (
              <ul className="mb-2 space-y-0.5 text-sm text-warning">
                {inv.warnings.map((w) => <li key={w}>• {w}</li>)}
              </ul>
            )}
            <div className="overflow-hidden rounded-md border bg-card">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-subtle text-left text-muted-foreground">
                    <th className="py-1.5 pl-3 pr-3 font-medium">Row</th>
                    <th className="py-1.5 pr-3 font-medium">Category</th>
                    <th className="py-1.5 pr-3 font-medium">Brand</th>
                    <th className="py-1.5 pr-3 font-medium">Item</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Qty</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Rate</th>
                    <th className="py-1.5 pr-3 text-right font-medium">GST</th>
                    <th className="py-1.5 pr-3 text-right font-medium">MRP</th>
                  </tr>
                </thead>
                <tbody>
                  {inv.items.map((it) => (
                    <Fragment key={it.rowNumber}>
                      <tr className="border-t border-border/60">
                        <td className="py-1.5 pl-3 pr-3 font-mono text-muted-foreground">{it.rowNumber}</td>
                        <td className="py-1.5 pr-3">
                          {it.categoryLabel ?? <span className="text-destructive">{it.categoryName || 'none'}?</span>}
                        </td>
                        <td className="py-1.5 pr-3">{it.brand || <span className="text-destructive">none?</span>}</td>
                        <td className="py-1.5 pr-3 font-medium">
                          {it.modelNumber}
                          {it.serialNumber ? <span className="font-normal text-muted-foreground"> · {it.serialNumber}</span> : null}
                          {it.isDemoUnit && <Badge tone="neutral" className="ml-1">Display</Badge>}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">{it.quantity}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">{formatINR(it.rate)}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">{formatINR(it.gstAmount)}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">{formatINR(it.mrp)}</td>
                      </tr>
                      <tr>
                        <td />
                        <td colSpan={7} className="pb-2 pr-3">
                          {editingRow === it.rowNumber && !imported && !ctx.discarded ? (
                            <ItemEditor
                              item={it}
                              row={ctx.rowByNumber.get(it.rowNumber)}
                              definitionsFor={ctx.definitionsFor}
                              categoryOptions={ctx.categoryOptions}
                              sameItemLines={ctx.lineCountOfItem(it.rowNumber)}
                              onCancel={() => setEditingRow(null)}
                              onSave={(patch) => {
                                setEditingRow(null);
                                ctx.onEditItem(it.rowNumber, patch);
                              }}
                            />
                          ) : (
                            <ProductDetails
                              item={it}
                              definitions={(it.categoryId && ctx.definitionsFor(it.categoryId)) || []}
                              note={ctx.lookupNotes[it.rowNumber]}
                              finding={ctx.findingRows.has(it.rowNumber)}
                              readOnly={Boolean(imported || inv.duplicateOf || ctx.discarded)}
                              onEdit={() => setEditingRow(it.rowNumber)}
                              onFind={() => ctx.onFindDetails([it.rowNumber])}
                            />
                          )}
                        </td>
                      </tr>
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {!imported && !inv.duplicateOf && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={ctx.onImport} loading={ctx.importing} disabled={!ready || ctx.busy}>
                  Import this invoice · {formatINR(inv.netAmount)}
                </Button>
                {lacking.length > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={finding}
                    disabled={finding || ctx.busy}
                    onClick={() => ctx.onFindDetails(lacking.map((it) => it.rowNumber))}
                  >
                    <Globe className="mr-1.5 h-3.5 w-3.5" /> Fill missing details from the web
                  </Button>
                )}
                {!ready && !ctx.discarded && (
                  <span className="text-xs text-muted-foreground">Fix the problems above to import this invoice.</span>
                )}
                {ctx.onSetAside && !ctx.discarded && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="ml-auto"
                    disabled={ctx.busy || ctx.settingAside}
                    onClick={() => ctx.onSetAside!(true)}
                    title="Leave this invoice out of the import; it can be restored"
                  >
                    Discard invoice
                  </Button>
                )}
                {ctx.discarded && (
                  <span className="text-xs text-muted-foreground">
                    Discarded — it will not be imported.{' '}
                    {ctx.onSetAside && (
                      <button type="button" className="text-primary underline" onClick={() => ctx.onSetAside!(false)}>
                        Restore
                      </button>
                    )}
                  </span>
                )}
              </div>
            )}
          </td>
        </tr>
      )}
      {open && (
        <tr aria-hidden className="bg-background">
          <td colSpan={7} className="h-3 p-0" />
        </tr>
      )}
    </>
  );
}

function Done({ result, onAgain }: { result: PurchaseImportResult; onAgain: () => void }) {
  const failed = result.results.filter((r) => r.status === 'failed');
  const skipped = result.results.filter((r) => r.status === 'skipped');
  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3 rounded-lg border border-success/30 bg-success-muted px-5 py-4">
        <CheckCircle2 className="mt-0.5 h-5 w-5 text-success" />
        <div className="text-sm">
          <p className="font-semibold">
            {result.created} invoice{result.created === 1 ? '' : 's'} imported.
          </p>
          <p className="text-muted-foreground">
            {result.skipped > 0 && `${result.skipped} already recorded and skipped. `}
            {result.failed > 0 && `${result.failed} not imported — see below.`}
          </p>
        </div>
      </div>
      {result.batchId && result.created > 0 && <FetchWebDetails batchId={result.batchId} />}
      {failed.length > 0 && (
        <div className="rounded-lg border bg-card">
          <h2 className="text-title border-b px-5 py-3">Not imported</h2>
          <ul className="divide-y text-sm">
            {failed.map((f) => (
              <li key={f.key} className="px-5 py-2">
                <span className="font-medium">{f.distributorName} · {f.invoiceNumber || '(no number)'}</span>
                <span className="text-destructive"> — {f.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {skipped.length > 0 && (
        <div className="rounded-lg border bg-card">
          <h2 className="text-title border-b px-5 py-3">Already recorded, so left as they are</h2>
          <ul className="divide-y text-sm">
            {skipped.map((s) => (
              <li key={s.key} className="flex flex-wrap items-center gap-x-3 px-5 py-2">
                <span className="font-medium">{s.distributorName} · {s.invoiceNumber}</span>
                <span className="text-muted-foreground">{s.message}</span>
                {s.purchaseId && (
                  <Link to={`/purchases/${s.purchaseId}`} className="ml-auto text-primary underline">Review existing invoice</Link>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex gap-2">
        <Link to="/purchases"><Button>Go to purchases</Button></Link>
        <Button variant="outline" onClick={onAgain}>Import another file</Button>
      </div>
    </div>
  );
}

/** Models per pass. Small enough that progress moves, large enough to be quick. */
const DETAILS_PASS_SIZE = 5;

/**
 * Filling in what the register could not say, for a whole import run.
 *
 * A purchase register has no specification column of any kind, so every unit
 * it brings in starts with empty details and sits at cost. The lookup is one
 * web search per model — not per unit — but a month's register still names
 * around 200 models, which is far too long for one request. So it runs in
 * passes: each call takes the next few models and reports how many are left.
 * Stopping is safe, and starting again only fills what is still blank.
 */
function FetchWebDetails({ batchId }: { batchId: string }) {
  const { data: status } = useEnrichBatchStatusQuery(batchId);
  const pass = useEnrichBatchMutation();

  const [isRunning, setIsRunning] = useState(false);
  const [models, setModels] = useState<ProductEnrichBatchModel[]>([]);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [unitsUpdated, setUnitsUpdated] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stopRequested = useRef(false);
  // Frozen when a run starts: the status query refreshes as models get filled
  // in, so reading the denominator off it would make the bar shrink as it fills.
  const [plannedTotal, setPlannedTotal] = useState<number | null>(null);

  const processed = models.length;
  const total = plannedTotal ?? status?.pendingModels ?? 0;
  const filledModels = models.filter((model) => model.filled.length > 0 || model.mrpSuggestion !== null);

  const run = async () => {
    stopRequested.current = false;
    setPlannedTotal(processed + (remaining ?? status?.pendingModels ?? 0));
    setIsRunning(true);
    setError(null);
    setNotice(null);
    try {
      for (;;) {
        const result = await pass.mutateAsync({ batchId, limit: DETAILS_PASS_SIZE });
        if (!result.aiEnabled) {
          setNotice(result.message ?? 'Fetching product details is switched off.');
          break;
        }
        setModels((prev) => [...prev, ...result.models]);
        setUnitsUpdated((prev) => prev + result.unitsUpdated);
        setRemaining(result.remainingModels);
        if (result.remainingModels === 0 || stopRequested.current) break;
      }
    } catch (e) {
      setError(apiError(e));
    } finally {
      setIsRunning(false);
    }
  };

  if (status && status.aiEnabled && status.pendingModels === 0 && processed === 0) {
    return null;
  }

  return (
    <div className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-3">
        <div>
          <h2 className="text-title">Fetch product details from the web</h2>
          <p className="text-caption">
            The register carried only costs, so these units have no specifications and no real
            MRP. Each model is looked up once and the answer applied to every unit of it.
          </p>
        </div>
        {status?.aiEnabled !== false && (
          <div className="flex shrink-0 gap-2">
            {isRunning ? (
              <Button variant="outline" onClick={() => { stopRequested.current = true; }}>
                Stop after this batch
              </Button>
            ) : (
              <Button onClick={run} disabled={remaining === 0}>
                {processed > 0 ? 'Carry on' : `Fetch details for ${total} model${total === 1 ? '' : 's'}`}
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="space-y-3 px-5 py-4 text-sm">
        {status?.aiEnabled === false && (
          <p className="text-warning">
            Fetching details needs an AI key. Set OPENAI_API_KEY to look specifications up on the
            web — the units are imported either way and can be filled in by hand.
          </p>
        )}

        {notice && <p className="text-warning">{notice}</p>}

        {status?.aiEnabled && processed === 0 && !isRunning && !notice && (
          <p className="text-muted-foreground">
            {status.pendingModels} model{status.pendingModels === 1 ? '' : 's'} across{' '}
            {status.pendingUnits} unit{status.pendingUnits === 1 ? '' : 's'} have no details yet.
            This takes a few seconds per model, and you can stop and carry on later.
          </p>
        )}

        {(isRunning || processed > 0) && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              {isRunning && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
              <span className="font-medium">
                {processed} of {total} model{total === 1 ? '' : 's'} looked up
              </span>
              <span className="text-muted-foreground">
                · details filled for {filledModels.length} · {unitsUpdated} unit
                {unitsUpdated === 1 ? '' : 's'} updated
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0}%` }}
              />
            </div>
            {remaining === 0 && !isRunning && (
              <p className="text-success">
                Every model in this import has been looked up. Any MRP found is saved as a
                suggestion on the unit — nothing has been priced.
              </p>
            )}
          </div>
        )}

        {error && (
          <p className="flex items-start gap-2 text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {error}
          </p>
        )}

        {models.length > 0 && (
          <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">
            {[...models].reverse().map((model) => (
              <li key={`${model.brand}-${model.modelNumber}`} className="px-3 py-2">
                <span className="font-medium">
                  {model.brand} {model.modelNumber}
                </span>
                <span className="text-muted-foreground"> · {model.units} unit{model.units === 1 ? '' : 's'}</span>
                {model.filled.length > 0 ? (
                  <span className="text-muted-foreground"> · {model.filled.join(', ')}</span>
                ) : (
                  <span className="text-muted-foreground"> · {model.note ?? 'nothing found'}</span>
                )}
                {model.mrpSuggestion !== null && (
                  <span className="text-muted-foreground"> · MRP suggestion {formatINR(model.mrpSuggestion)}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** A saved sheet, picked up again: what was read, without the reader's own report. */
function SavedSheetSummary({ fileName, rows }: { fileName: string; rows: PurchaseImportRow[] }) {
  const invoices = new Set(rows.map((r) => `${r.distributorName}|${r.invoiceNumber}|${r.invoiceDate}`)).size;
  const units = rows.reduce((n, r) => n + (Number(r.quantity) || 0), 0);
  const imeis = rows.reduce((n, r) => n + (r.unitImeis?.flat().length ?? 0), 0);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-5 py-4">
      <div className="flex items-center gap-2">
        <FileSpreadsheet className="h-4 w-4 text-primary" />
        <span className="font-medium">{fileName}</span>
        <span className="text-xs text-muted-foreground">· saved import, read when it was uploaded</span>
      </div>
      <Badge tone="neutral">
        {invoices} invoices · {rows.length} item lines · {units} units{imeis ? ` · ${imeis} IMEI numbers` : ''}
      </Badge>
    </div>
  );
}

/**
 * What was read out of a Tally register, and whether it reconciles.
 *
 * The register prints its own Grand Total, which is the best proof that the
 * file was read correctly — so it is checked and shown before anything else.
 */
function TallySummary({ read, fileName }: { read: TallyRead; fileName: string }) {
  const checks = checkAgainstGrandTotal(read);
  const allOk = checks.length > 0 && checks.every((check) => check.ok);
  const issues = read.parse.vouchers.filter((voucher) => voucher.issues.length > 0);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-title flex items-center gap-2">
            <FileSpreadsheet className="h-4 w-4 text-primary" />
            Tally purchase register
          </h2>
          <p className="text-caption">
            {fileName}
            {read.parse.period && <> · {read.parse.period}</>}
            {read.parse.ownerName && <> · {read.parse.ownerName}</>}
          </p>
        </div>
        <Badge tone="neutral">{describeTallyRead(read)}</Badge>
      </div>

      {checks.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-3 text-xs">
          <span className={cn("font-medium", allOk ? "text-success" : "text-destructive")}>
            {allOk ? 'Matches the sheet Grand Total' : 'Does not match the sheet Grand Total'}
          </span>
          {checks.map((check) => (
            <span key={check.label} className="inline-flex items-center gap-1 text-muted-foreground">
              {check.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-success" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 text-destructive" />
              )}
              {check.label}
            </span>
          ))}
        </div>
      )}

      {issues.length > 0 && (
        <div className="border-t border-border pt-3">
          <p className="text-sm font-medium text-warning">
            {issues.length} voucher{issues.length === 1 ? "" : "s"} do not add up in the sheet itself
          </p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {issues.slice(0, 5).map((voucher) => (
              <li key={voucher.rowNumber}>
                Row {voucher.rowNumber}, {voucher.supplierName}: {voucher.issues[0]}
              </li>
            ))}
            {issues.length > 5 && <li>…and {issues.length - 5} more.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * What was read out of the shop's own purchase sheet, and how its columns
 * lined up.
 *
 * The shops change their export over time, so the columns are reported
 * rather than silently coerced: anything unrecognised is shown with example
 * values, so a column added upstream is noticed here instead of going
 * quietly missing from the stock it should have described.
 */
function SheetSummary({ read, fileName }: { read: PurchaseSheetRead; fileName: string }) {
  const { columns } = read;
  const imeiCount = read.rows.reduce((sum, row) => sum + (row.unitImeis?.flat().length ?? 0), 0);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-title flex items-center gap-2">
            <FileSpreadsheet className="h-4 w-4 text-primary" />
            Purchase sheet
          </h2>
          <p className="text-caption">
            {fileName}
            {read.parse.sheetName && <> · {read.parse.sheetName}</>}
            {read.imeiSheet && <> · IMEI numbers from “{read.imeiSheet.sheetName}”</>}
          </p>
        </div>
        <Badge tone="neutral">{describePurchaseSheet(read)}</Badge>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-3 text-xs">
        <span className="inline-flex items-center gap-1 text-success">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {columns.recognised.length} columns recognised
        </span>
        {imeiCount > 0 && (
          <span className="text-muted-foreground">{imeiCount} IMEI numbers matched to units</span>
        )}
        {columns.missingOptional.length > 0 && (
          <span className="text-muted-foreground">
            not in this sheet: {columns.missingOptional.join(", ")}
          </span>
        )}
      </div>

      {columns.unknown.length > 0 && (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <AlertTriangle className="h-4 w-4 text-warning" />
            {columns.unknown.length} column{columns.unknown.length === 1 ? "" : "s"} this import does not know
          </p>
          <ul className="mt-2 space-y-1 text-xs">
            {columns.unknown.map((column) => (
              <li key={column.heading}>
                <span className="font-medium">{column.heading}</span>
                {column.samples.length > 0 && (
                  <span className="text-muted-foreground"> — for example {column.samples.join(", ")}</span>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">
            Their values are read but not stored anywhere yet. Tell me what they mean and I will add them as
            product fields; until then the rest of the sheet imports as normal.
          </p>
        </div>
      )}

      {read.imeiProblems.length > 0 && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <AlertCircle className="h-4 w-4 text-destructive" />
            {read.imeiProblems.length} line{read.imeiProblems.length === 1 ? "" : "s"} whose IMEI numbers do not add up
          </p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {read.imeiProblems.slice(0, 5).map((problem) => (
              <li key={problem.rowNumber}>
                Row {problem.rowNumber}, {problem.item}: {problem.issue}
              </li>
            ))}
          </ul>
        </div>
      )}

      {read.parse.invoices.some((invoice) => invoice.issues.length > 0) && (
        <div className="border-t border-border pt-3">
          <p className="text-sm font-medium text-warning">Some invoices do not hang together</p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {read.parse.invoices.flatMap((invoice) =>
              invoice.issues.map((issue) => (
                <li key={`${invoice.key}-${issue}`}>
                  {invoice.invoiceNumber}: {issue}
                </li>
              )),
            ).slice(0, 5)}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * What was read out of a sheet of purchases made without a bill.
 *
 * These carry no tax and no supplier invoice number, so the things worth
 * saying are different: which product types the sheet names, whether the
 * shop has a category for each, and how far its own numbering has run.
 */
function UnbilledSummary({ read, fileName }: { read: UnbilledRead; fileName: string }) {
  const { columns } = read;

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-title flex items-center gap-2">
            <FileSpreadsheet className="h-4 w-4 text-primary" />
            Purchases without a bill
          </h2>
          <p className="text-caption">
            {fileName}
            {read.parse.sheetName && <> · {read.parse.sheetName}</>}
          </p>
        </div>
        <Badge tone="neutral">{describeUnbilledSheet(read)}</Badge>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-3 text-xs">
        <span className="inline-flex items-center gap-1 text-success">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {columns.recognised.length} columns recognised
        </span>
        <span className="text-muted-foreground">No tax: these carry none.</span>
        {read.highestNumbers.length > 0 && (
          <span className="text-muted-foreground">
            numbering reaches {read.highestNumbers.map((h) => `${h.prefix}${h.number}`).join(', ')}
          </span>
        )}
      </div>

      {columns.unknown.length > 0 && (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <AlertTriangle className="h-4 w-4 text-warning" />
            {columns.unknown.length} column{columns.unknown.length === 1 ? '' : 's'} this import does not know
          </p>
          <ul className="mt-2 space-y-1 text-xs">
            {columns.unknown.map((column) => (
              <li key={column.heading}>
                <span className="font-medium">{column.heading}</span>
                {column.samples.length > 0 && (
                  <span className="text-muted-foreground"> — for example {column.samples.join(', ')}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {read.unknownTypes.length > 0 && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <AlertCircle className="h-4 w-4 text-destructive" />
            {read.unknownTypes.length} product type{read.unknownTypes.length === 1 ? '' : 's'} you have no category for
          </p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {read.unknownTypes.map((type) => (
              <li key={`${type.type}-${type.subType}`}>
                {type.type}
                {type.subType && <> › {type.subType}</>}
                {' '}— {type.rows} item{type.rows === 1 ? '' : 's'}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">
            Add them below, or in Settings, and upload again.
          </p>
        </div>
      )}

      {read.parse.invoices.some((invoice) => invoice.issues.length > 0) && (
        <div className="border-t border-border pt-3">
          <p className="text-sm font-medium text-warning">Some purchases do not hang together</p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {read.parse.invoices
              .flatMap((invoice) => invoice.issues.map((issue) => ({ key: invoice.key, issue })))
              .slice(0, 5)
              .map((entry) => (
                <li key={`${entry.key}-${entry.issue}`}>{entry.issue}</li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}
