import type { Prisma } from '@prisma/client';
import type {
  CreateImportDraftRequest,
  ImportDraftDecisions,
  ImportDraftInvoice,
  ImportDraftInvoiceStatus,
  ImportDraftSummary,
  PendingImportInvoice,
  PurchaseImportDraft,
  PurchaseImportPreview,
  PurchaseImportRequest,
  PurchaseImportResult,
  PurchaseImportRow,
} from '@retailerp/shared-types';
import { prisma } from '../../config/database.js';
import { importInvoiceKey } from './purchases.import.js';

/**
 * Purchase sheets kept while they are reviewed.
 *
 * A seven-month sheet is hundreds of invoices; checking them is a day's work,
 * not a sitting. So a sheet is saved as soon as it is read, every check saves
 * the rows and the person's answers with it, and each import records what was
 * brought in. Reopening it reruns only the cheap server check — no upload, no
 * reading, no model calls for items already identified.
 */

export class DraftError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

interface ShopContext {
  tenantId: string;
  shopId: string;
  allShops?: boolean;
  shopIds?: string[];
}

const PENDING: ImportDraftInvoiceStatus[] = ['identify', 'ready', 'problems'];
const round2 = (n: number) => Math.round(n * 100) / 100;

const summarySelect = {
  id: true, fileName: true, sourceFormat: true, stage: true, status: true, invoices: true,
  createdAt: true, updatedAt: true, shopId: true,
  shop: { select: { id: true, name: true, code: true } },
  creator: { select: { fullName: true } },
} satisfies Prisma.PurchaseImportDraftSelect;

type SummaryRow = Prisma.PurchaseImportDraftGetPayload<{ select: typeof summarySelect }>;
type FullRow = Prisma.PurchaseImportDraftGetPayload<{
  select: typeof summarySelect & {
    billed: true; period: true; sheetOwnerName: true; sourceRows: true; rows: true; skippedRows: true;
    decisions: true; discardedKeys: true; imported: true; batchId: true;
  };
}>;

function countOf(invoices: ImportDraftInvoice[]): Record<ImportDraftInvoiceStatus, number> {
  const counts: Record<ImportDraftInvoiceStatus, number> = {
    identify: 0, ready: 0, problems: 0, recorded: 0, imported: 0, discarded: 0,
  };
  for (const inv of invoices) counts[inv.status] += 1;
  return counts;
}

function toSummary(row: SummaryRow): ImportDraftSummary {
  const invoices = (row.invoices ?? []) as unknown as ImportDraftInvoice[];
  return {
    id: row.id,
    fileName: row.fileName,
    sourceFormat: row.sourceFormat,
    stage: row.stage === 'review' ? 'review' : 'identify',
    status: row.status === 'completed' || row.status === 'discarded' ? row.status : 'open',
    shop: row.shop,
    createdByName: row.creator?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    counts: countOf(invoices),
  };
}

function toDraft(row: FullRow): PurchaseImportDraft {
  return {
    ...toSummary(row),
    billed: row.billed,
    period: row.period,
    sheetOwnerName: row.sheetOwnerName,
    sourceRows: row.sourceRows as unknown as PurchaseImportRow[],
    rows: row.rows as unknown as PurchaseImportRow[],
    skippedRows: row.skippedRows as unknown as number[],
    decisions: row.decisions as unknown as ImportDraftDecisions,
    invoices: row.invoices as unknown as ImportDraftInvoice[],
    discardedKeys: row.discardedKeys as unknown as string[],
    imported: row.imported as unknown as PurchaseImportDraft['imported'],
    batchId: row.batchId,
  };
}

const fullSelect = {
  ...summarySelect,
  billed: true, period: true, sheetOwnerName: true, sourceRows: true, rows: true, skippedRows: true,
  decisions: true, discardedKeys: true, imported: true, batchId: true,
} as const;

/** Invoices of a sheet whose items are not yet identified: grouped, nothing checked. */
function invoicesFromRows(rows: PurchaseImportRow[]): ImportDraftInvoice[] {
  const byKey = new Map<string, ImportDraftInvoice>();
  for (const row of rows) {
    const key = importInvoiceKey(row);
    const inv = byKey.get(key) ?? {
      key,
      invoiceNumber: row.invoiceNumber,
      invoiceDate: row.invoiceDate,
      supplier: row.distributorName,
      units: 0,
      netAmount: 0,
      status: 'identify' as const,
      problems: 0,
      purchaseId: null,
    };
    const quantity = Number(row.quantity) || 0;
    inv.units += quantity;
    inv.netAmount = round2(inv.netAmount + (row.amount ?? (row.rate ?? 0) * quantity) + (row.gstAmount ?? 0));
    byKey.set(key, inv);
  }
  return [...byKey.values()];
}

/** Where each invoice stands after a check, with what was set aside or imported. */
function invoicesFromPreview(
  preview: PurchaseImportPreview,
  discarded: Set<string>,
  imported: PurchaseImportDraft['imported'],
): ImportDraftInvoice[] {
  return preview.invoices.map((inv) => {
    const done = imported[inv.key];
    const status: ImportDraftInvoiceStatus = discarded.has(inv.key)
      ? 'discarded'
      : done
        ? 'imported'
        : inv.duplicateOf
          ? 'recorded'
          : inv.errors.length > 0 || inv.possibleDuplicate
            ? 'problems'
            : 'ready';
    return {
      key: inv.key,
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.invoiceDate,
      supplier: inv.distributor.name,
      units: inv.unitCount,
      netAmount: inv.netAmount,
      status,
      problems: inv.errors.length + (inv.possibleDuplicate ? 1 : 0),
      purchaseId: done?.purchaseId ?? inv.duplicateOf?.purchaseId ?? null,
    };
  });
}

/** Finished once nothing is left to decide. */
const statusAfter = (stage: string, invoices: ImportDraftInvoice[]) =>
  stage === 'review' && !invoices.some((inv) => PENDING.includes(inv.status)) ? 'completed' : 'open';

const decisionsOf = (request: PurchaseImportRequest): ImportDraftDecisions => ({
  categoryMap: request.categoryMap ?? {},
  distributorChoices: request.distributorChoices ?? {},
  distributorOverwrites: request.distributorOverwrites ?? {},
  updateDistributors: request.updateDistributors ?? true,
  markPaid: request.markPaid ?? null,
});

export const purchaseImportDrafts = {
  async create(body: CreateImportDraftRequest, ctx: ShopContext & { userId: string }): Promise<PurchaseImportDraft> {
    if (ctx.allShops) throw new DraftError('Switch to a single shop to import purchases');
    const rows = body.rows as unknown as Prisma.InputJsonValue;
    const row = await prisma.purchaseImportDraft.create({
      data: {
        tenantId: ctx.tenantId,
        shopId: ctx.shopId,
        fileName: body.fileName.slice(0, 255) || 'spreadsheet',
        sourceFormat: body.sourceFormat,
        billed: body.billed,
        period: body.period || null,
        sheetOwnerName: body.sheetOwnerName || null,
        stage: body.stage ?? 'identify',
        sourceRows: rows,
        rows,
        skippedRows: (body.skippedRows ?? []) as Prisma.InputJsonValue,
        invoices: invoicesFromRows(body.rows) as unknown as Prisma.InputJsonValue,
        createdBy: ctx.userId,
      },
      select: fullSelect,
    });
    return toDraft(row);
  },

  /**
   * A saved import in the shop being worked in. Another shop's is refused by name, and so is
   * one asked for as the other kind (`billed`), which has a permission of its own.
   */
  async load(id: string, ctx: ShopContext, billed?: boolean): Promise<PurchaseImportDraft> {
    const row = await prisma.purchaseImportDraft.findFirst({ where: { id, tenantId: ctx.tenantId }, select: fullSelect });
    if (!row || row.status === 'discarded') throw new DraftError('This import is no longer under review.', 404);
    if (ctx.allShops || row.shopId !== ctx.shopId) {
      throw new DraftError(
        `This import is for ${row.shop?.name ?? 'another shop'}${row.shop?.code ? ` (${row.shop.code})` : ''}. Switch to that shop to continue it.`,
        409,
      );
    }
    if (billed !== undefined && row.billed !== billed) {
      throw new DraftError(`This sheet was saved as goods bought ${row.billed ? 'with' : 'without'} a bill.`, 409);
    }
    return toDraft(row);
  },

  /** Every invoice still waiting, across the open imports of the shops in view and the kinds the person may import. */
  async pending(ctx: ShopContext, billedKinds: boolean[]): Promise<{ invoices: PendingImportInvoice[]; drafts: ImportDraftSummary[] }> {
    const shopIds = ctx.allShops && ctx.shopIds?.length ? ctx.shopIds : [ctx.shopId];
    const rows = await prisma.purchaseImportDraft.findMany({
      where: { tenantId: ctx.tenantId, shopId: { in: shopIds }, status: 'open', OR: billedKinds.map((billed) => ({ billed })) },
      select: summarySelect,
      orderBy: { createdAt: 'desc' },
    });
    const invoices: PendingImportInvoice[] = [];
    for (const row of rows) {
      for (const inv of (row.invoices ?? []) as unknown as ImportDraftInvoice[]) {
        if (!PENDING.includes(inv.status)) continue;
        invoices.push({
          ...inv,
          draftId: row.id,
          fileName: row.fileName,
          stage: row.stage === 'review' ? 'review' : 'identify',
          shop: row.shop,
          uploadedAt: row.createdAt.toISOString(),
          uploadedByName: row.creator?.fullName ?? null,
        });
      }
    }
    invoices.sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.invoiceNumber.localeCompare(b.invoiceNumber));
    return { invoices, drafts: rows.map(toSummary) };
  },

  /** A check was run: keep the rows and answers it was run with, and where each invoice stands. */
  async recordPreview(draft: PurchaseImportDraft, request: PurchaseImportRequest, preview: PurchaseImportPreview) {
    const invoices = invoicesFromPreview(preview, new Set(draft.discardedKeys), draft.imported);
    await prisma.purchaseImportDraft.update({
      where: { id: draft.id },
      data: {
        stage: 'review',
        rows: request.rows as unknown as Prisma.InputJsonValue,
        decisions: decisionsOf(request) as unknown as Prisma.InputJsonValue,
        invoices: invoices as unknown as Prisma.InputJsonValue,
        status: statusAfter('review', invoices),
      },
    });
  },

  /** Invoices were imported: remember them, so they show as done and never import twice. */
  async recordCommit(draft: PurchaseImportDraft, request: PurchaseImportRequest, result: PurchaseImportResult) {
    const imported = { ...draft.imported };
    for (const r of result.results) {
      if (r.status === 'created' && r.purchaseId) {
        imported[r.key] = { purchaseId: r.purchaseId, invoiceNumber: r.invoiceNumber, distributorName: r.distributorName };
      }
    }
    const invoices = draft.invoices.map((inv) =>
      imported[inv.key] ? { ...inv, status: 'imported' as const, purchaseId: imported[inv.key].purchaseId } : inv,
    );
    await prisma.purchaseImportDraft.update({
      where: { id: draft.id },
      data: {
        stage: 'review',
        rows: request.rows as unknown as Prisma.InputJsonValue,
        decisions: decisionsOf(request) as unknown as Prisma.InputJsonValue,
        imported: imported as unknown as Prisma.InputJsonValue,
        invoices: invoices as unknown as Prisma.InputJsonValue,
        batchId: result.batchId ?? draft.batchId,
        status: statusAfter('review', invoices),
      },
    });
  },

  /** Set invoices aside — or bring them back. Imported ones stay imported. */
  async discardInvoices(id: string, keys: string[], discard: boolean, ctx: ShopContext): Promise<PurchaseImportDraft> {
    const draft = await this.load(id, ctx);
    const set = new Set(draft.discardedKeys);
    for (const key of keys) {
      if (draft.imported[key]) continue;
      if (discard) set.add(key);
      else set.delete(key);
    }
    const invoices = draft.invoices.map((inv) => {
      if (inv.status === 'imported') return inv;
      if (set.has(inv.key)) return { ...inv, status: 'discarded' as const };
      // Brought back: as it stood before, which the next check confirms.
      if (inv.status === 'discarded') {
        return { ...inv, status: draft.stage === 'review' ? (inv.problems > 0 ? 'problems' as const : 'ready' as const) : 'identify' as const };
      }
      return inv;
    });
    const row = await prisma.purchaseImportDraft.update({
      where: { id },
      data: {
        discardedKeys: [...set] as Prisma.InputJsonValue,
        invoices: invoices as unknown as Prisma.InputJsonValue,
        status: statusAfter(draft.stage, invoices),
      },
      select: fullSelect,
    });
    return toDraft(row);
  },

  /** Throw the whole import away. What was already imported stays on file. Any shop in view. */
  async discard(id: string, ctx: ShopContext): Promise<void> {
    const row = await prisma.purchaseImportDraft.findFirst({
      where: { id, tenantId: ctx.tenantId },
      select: { shopId: true, status: true },
    });
    const inView = ctx.allShops && ctx.shopIds?.length ? ctx.shopIds.includes(row?.shopId ?? '') : row?.shopId === ctx.shopId;
    if (!row || row.status === 'discarded' || !inView) throw new DraftError('This import is no longer under review.', 404);
    await prisma.purchaseImportDraft.update({ where: { id }, data: { status: 'discarded' } });
  },
};
