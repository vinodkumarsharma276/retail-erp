import { useState } from 'react';
import { AlertTriangle, Building2, Check, Globe, Link2, Pencil, Plus, Search, Undo2, X } from 'lucide-react';
import type {
  DistributorOverwriteField,
  ImportAttributeDefinition,
  PurchaseImportPreviewInvoice,
  PurchaseImportPreviewItem,
  PurchaseImportRow,
} from '@retailerp/shared-types';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { Select } from '../../components/ui/select';
import { CategorySelect } from '../../components/CategorySelect';
import { Input } from '../../components/ui/input';
import { useDebounce } from '../../hooks/useDebounce';
import { useDistributorsQuery } from '../../hooks/useDistributors';

/**
 * The parts of one invoice on the import review: who it is from, and what
 * each product on it is, in as much detail as its category asks for.
 */

// --- Supplier -----------------------------------------------------------------

export interface SupplierActions {
  /** `null` undoes the choice and goes back to automatic matching. */
  choose: (sheetKey: string, choice: string | null) => void;
  replace: (distributorId: string, field: DistributorOverwriteField, replace: boolean) => void;
  /** Open the distributor form, filled in from the sheet. */
  add: (supplier: PurchaseImportPreviewInvoice['distributor']) => void;
  /** Whether this person may add distributors. */
  canAdd: boolean;
}

const SUPPLIERS_SHOWN = 8;

/** Any supplier the shop has on file, for one the sheet names in a way nothing here recognised. */
function SupplierSearch({
  busy,
  onChoose,
  onClose,
}: {
  busy: boolean;
  onChoose: (distributorId: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const search = useDebounce(text.trim(), 300);
  const query = useDistributorsQuery({
    page: 1, pageSize: SUPPLIERS_SHOWN, search: search || undefined, sortBy: 'companyName', sortDir: 'asc',
  });
  const found = query.data?.data ?? [];
  const more = (query.data?.pagination.totalItems ?? 0) - found.length;

  return (
    <div className="mt-2 rounded-md border bg-card p-2.5">
      <div className="flex items-center gap-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Input
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Search this shop’s suppliers…"
          aria-label="Search this shop’s suppliers"
          className="h-8 text-xs"
        />
        <Button size="xs" variant="ghost" onClick={onClose}>Close</Button>
      </div>
      <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto">
        {found.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2 rounded border px-2.5 py-1.5">
            <span className="font-medium">{s.companyName}</span>
            <span className="text-xs text-muted-foreground">
              {[s.gstNumber && `GSTIN ${s.gstNumber}`, s.phone && `ph ${s.phone}`, s.city].filter(Boolean).join(' · ')}
            </span>
            <Button size="xs" variant="outline" className="ml-auto" disabled={busy} onClick={() => onChoose(s.id)}>
              <Link2 className="mr-1 h-3 w-3" /> Use this supplier
            </Button>
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {query.isError
          ? 'Could not load the suppliers.'
          : query.isLoading
            ? 'Loading suppliers…'
            : found.length === 0
              ? 'No supplier of this shop matches.'
              : more > 0
                ? `${more} more — type to narrow.`
                : ''}
      </p>
    </div>
  );
}

/**
 * Which supplier the invoice is from, and anything the person has to decide
 * about it. A decision is per supplier, not per invoice: it applies to every
 * invoice the sheet has from them.
 */
export function SupplierPanel({
  inv,
  invoicesFromSupplier,
  actions,
  busy,
}: {
  inv: PurchaseImportPreviewInvoice;
  invoicesFromSupplier: number;
  actions: SupplierActions;
  busy: boolean;
}) {
  const d = inv.distributor;
  const [searching, setSearching] = useState(false);
  const supplierSearch = searching && (
    <SupplierSearch
      busy={busy}
      onClose={() => setSearching(false)}
      onChoose={(id) => {
        setSearching(false);
        actions.choose(d.sheetKey, id);
      }}
    />
  );
  const scope =
    invoicesFromSupplier > 1 ? ` Applies to all ${invoicesFromSupplier} invoices from this supplier in the sheet.` : '';
  const details = [
    d.gstNumber && `GSTIN ${d.gstNumber}`,
    d.sheetDetails.phone && `ph ${d.sheetDetails.phone}`,
    [d.sheetDetails.address, d.sheetDetails.city, d.sheetDetails.state].filter(Boolean).join(', '),
  ].filter(Boolean);

  // On file, matched by GSTIN or name, or linked by the person.
  if (d.matchedId) {
    const how =
      d.matchedBy === 'gst' ? 'matched by GSTIN' : d.matchedBy === 'user' ? 'linked by you' : 'matched by name — check it is the same business';
    return (
      <div className={cn('mb-3 rounded-md border px-3 py-2.5 text-sm', d.matchedBy === 'name' ? 'border-warning/40 bg-warning/5' : 'bg-card')}>
        <div className="flex flex-wrap items-center gap-2">
          <Building2 className="h-4 w-4 text-muted-foreground" />
          <span>
            Supplier on file: <span className="font-semibold">{d.matchedName}</span>
          </span>
          <span className="text-xs text-muted-foreground">({how})</span>
          {d.matchedBy === 'user' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => actions.choose(d.sheetKey, null)}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground underline hover:text-foreground"
            >
              <Undo2 className="h-3 w-3" /> Undo
            </button>
          )}
          {!searching && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setSearching(true)}
              className="text-xs text-muted-foreground underline hover:text-foreground"
            >
              Choose another
            </button>
          )}
        </div>
        {supplierSearch}
        {d.matchedName !== d.name && (
          <p className="mt-1 text-xs text-muted-foreground">The sheet calls them “{d.name}”.</p>
        )}
        {d.differences.length > 0 && (
          <div className="mt-2 border-t pt-2">
            <p className="text-xs font-medium">
              The sheet and the record disagree. Tick what should change on the supplier’s record.{scope}
            </p>
            <ul className="mt-1.5 space-y-1">
              {d.differences.map((diff) => (
                <li key={diff.field} className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-3.5 w-3.5"
                    checked={diff.replace}
                    disabled={busy}
                    onChange={(e) => actions.replace(d.matchedId!, diff.field, e.target.checked)}
                    aria-label={`Replace ${diff.label} with the sheet's value`}
                  />
                  <span>
                    <span className="font-medium">{diff.label}:</span>{' '}
                    <span className={cn(diff.replace && 'line-through', 'text-muted-foreground')}>{diff.onFile}</span>
                    {' → '}
                    <span className={cn(!diff.replace && 'text-muted-foreground')}>{diff.sheet}</span>
                    {!diff.replace && <span className="text-muted-foreground"> (keeping the record)</span>}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  // Not on file. Nothing is created behind the person's back: they link it
  // to a supplier it looks like, or add it through the distributor form —
  // which runs the same duplicate checks as adding one by hand.
  const hasLookAlikes = d.lookAlikes.length > 0;
  return (
    <div className={cn('mb-3 rounded-md border px-3 py-2.5 text-sm', hasLookAlikes ? 'border-warning/50 bg-warning/5' : 'border-info/40 bg-info/5')}>
      <div className="flex flex-wrap items-center gap-2">
        {hasLookAlikes ? <AlertTriangle className="h-4 w-4 text-warning" /> : <Building2 className="h-4 w-4 text-info" />}
        <span>
          Supplier not on file: <span className="font-semibold">{d.name}</span>
        </span>
        <Badge tone="info">New</Badge>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {details.length > 0 ? `On the sheet: ${details.join(' · ')}. ` : ''}
        {hasLookAlikes
          ? 'Not matched by GSTIN or name, but these suppliers on file look like it — is it one of them?'
          : 'No supplier on file has this GSTIN, PAN, phone or a similar name.'}
      </p>
      {hasLookAlikes && (
        <ul className="mt-2 space-y-1.5">
          {d.lookAlikes.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center gap-2 rounded border bg-card px-2.5 py-1.5">
              <span className="font-medium">{l.name}</span>
              <span className="text-xs text-muted-foreground">
                {[l.gstNumber && `GSTIN ${l.gstNumber}`, l.phone && `ph ${l.phone}`, l.city].filter(Boolean).join(' · ')}
              </span>
              <span className="text-xs text-warning">{l.reasons.join('; ')}</span>
              <Button
                size="xs"
                variant="outline"
                className="ml-auto"
                disabled={busy}
                onClick={() => actions.choose(d.sheetKey, l.id)}
              >
                <Link2 className="mr-1 h-3 w-3" /> Same supplier
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {actions.canAdd ? (
          <Button size="xs" disabled={busy} onClick={() => actions.add(d)}>
            <Plus className="mr-1 h-3 w-3" /> {hasLookAlikes ? 'No — add as new distributor' : 'Add as new distributor'}
          </Button>
        ) : (
          <span className="text-xs font-medium text-destructive">
            You can’t add distributors — ask someone who can, then open this again.
          </span>
        )}
        {!searching && (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => setSearching(true)}>
            <Search className="mr-1 h-3 w-3" /> Find on file
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          The invoice can’t be imported until its supplier is linked or added.{scope}
        </span>
      </div>
      {supplierSearch}
    </div>
  );
}

// --- Product details -------------------------------------------------------------

const present = (value: unknown) => value !== null && value !== undefined && String(value).trim() !== '';

function attributeText(definition: ImportAttributeDefinition | undefined, value: string): string {
  if (definition?.type === 'checkbox') return value === 'true' || value === 'yes' ? 'Yes' : 'No';
  return value;
}

/**
 * Everything known about one product line: its category's details as far
 * as the sheet and the lookups filled them, what is still missing, and each
 * unit's IMEI numbers.
 */
export function ProductDetails({
  item,
  definitions,
  note,
  finding,
  readOnly = false,
  onEdit,
  onFind,
}: {
  item: PurchaseImportPreviewItem;
  definitions: ImportAttributeDefinition[];
  note?: string;
  finding: boolean;
  /** Already on file: shown, not changed here. */
  readOnly?: boolean;
  onEdit: () => void;
  onFind: () => void;
}) {
  const [allImeis, setAllImeis] = useState(false);
  const byName = new Map(definitions.map((d) => [d.name, d]));
  const known = [
    ...definitions.filter((d) => present(item.attributes[d.name])).map((d) => [d.name, d.label] as const),
    ...Object.keys(item.attributes)
      .filter((name) => !byName.has(name) && present(item.attributes[name]))
      .map((name) => [name, name] as const),
  ];
  const imeis = item.unitImeis.filter((unit) => unit.length > 0);
  const shownImeis = allImeis ? imeis : imeis.slice(0, 6);
  const canFind = Boolean(item.categoryId && item.brand && item.modelNumber);

  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-1.5 text-xs">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {known.map(([name, label]) => (
          <span key={name} className="rounded border border-border bg-muted/50 px-1.5 py-0.5">
            <span className="text-muted-foreground">{label}:</span>{' '}
            {attributeText(byName.get(name), String(item.attributes[name]))}
          </span>
        ))}
        {item.missingAttributes.map((m) => (
          <span key={m.name} className="rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-warning">
            {m.label} missing
          </span>
        ))}
        {known.length === 0 && item.missingAttributes.length === 0 && definitions.length === 0 && !item.requiresImei && (
          <span className="text-muted-foreground">No details are set up for this product type.</span>
        )}
        {(item.requiresImei || imeis.length > 0) && (
          <span className="flex w-full flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground">
              IMEI ({imeis.length} of {item.quantity} unit{item.quantity === 1 ? '' : 's'}):
            </span>
            {shownImeis.map((unit, i) => (
              <span key={i} className="rounded bg-muted px-1.5 py-0.5 font-mono">
                {unit.join(' / ')}
              </span>
            ))}
            {imeis.length > 6 && (
              <button type="button" className="underline" onClick={() => setAllImeis(!allImeis)}>
                {allImeis ? 'show fewer' : `+${imeis.length - 6} more`}
              </button>
            )}
            {item.requiresImei && imeis.length < item.quantity && (
              <span className="text-destructive">{item.quantity - imeis.length} missing</span>
            )}
          </span>
        )}
        {note && <span className="w-full text-muted-foreground">{note}</span>}
      </div>
      {!readOnly && (
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="xs" variant="outline" onClick={onEdit}>
          <Pencil className="mr-1 h-3 w-3" /> Edit
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={onFind}
          loading={finding}
          disabled={!canFind || finding}
          title={canFind ? 'Look this model’s details up on the web' : 'Needs a category, brand and model first'}
        >
          <Globe className="mr-1 h-3 w-3" /> Find details
        </Button>
      </div>
      )}
    </div>
  );
}

// --- Editing a product line ----------------------------------------------------------

export interface ItemPatch {
  /** The product itself: applies to every line of the same item in the sheet. */
  item: Pick<PurchaseImportRow, 'categoryId' | 'brand' | 'modelNumber' | 'color' | 'attributes' | 'isDemoUnit'>;
  /** This line only. */
  line: Pick<PurchaseImportRow, 'unitImeis'>;
}

/** "861…01, 861…02" → ["861…01", "861…02"]; a dual-SIM handset has two. */
const splitImeis = (text: string) => text.split(/[\s,/]+/).map((s) => s.trim()).filter(Boolean);

export function ItemEditor({
  item,
  row,
  definitionsFor,
  categoryOptions,
  sameItemLines,
  onSave,
  onCancel,
}: {
  item: PurchaseImportPreviewItem;
  row: PurchaseImportRow | undefined;
  definitionsFor: (categoryId: string | null) => ImportAttributeDefinition[] | undefined;
  categoryOptions: Array<{ id: string; label: string }>;
  /** Other lines in the sheet with the same item, which the product details also change. */
  sameItemLines: number;
  onSave: (patch: ItemPatch) => void;
  onCancel: () => void;
}) {
  const [categoryId, setCategoryId] = useState<string | null>(item.categoryId);
  const [brand, setBrand] = useState(item.brand);
  const [modelNumber, setModelNumber] = useState(item.modelNumber);
  const [color, setColor] = useState(row?.color ?? '');
  const [isDemoUnit, setIsDemoUnit] = useState(item.isDemoUnit);
  const [attributes, setAttributes] = useState<Record<string, string>>({ ...item.attributes });
  const [imeis, setImeis] = useState<string[]>(
    Array.from({ length: item.quantity }, (_, n) => (item.unitImeis[n] ?? []).join(', ')),
  );
  const definitions = definitionsFor(categoryId);
  const showImeis = item.requiresImei || item.unitImeis.some((unit) => unit.length > 0);
  const badImei = imeis.some((text) => splitImeis(text).some((v) => !/^\d{15}$/.test(v)));

  const save = () => {
    // Details a different product type does not have are dropped with it.
    const kept = definitions
      ? Object.fromEntries(
          Object.entries(attributes).filter(([name, value]) => definitions.some((d) => d.name === name) && present(value)),
        )
      : attributes;
    onSave({
      item: {
        categoryId,
        brand: brand.trim(),
        modelNumber: modelNumber.trim(),
        color: color.trim() || undefined,
        attributes: kept,
        isDemoUnit,
      },
      line: showImeis ? { unitImeis: imeis.map(splitImeis) } : {},
    });
  };

  return (
    <div className="space-y-3 rounded-md border border-primary/30 bg-card p-3 text-xs">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <label className="space-y-1">
          <span className="text-muted-foreground">Category</span>
          <CategorySelect
            value={categoryId}
            onChange={setCategoryId}
            options={categoryOptions}
            allowCreate
            className="h-8 text-xs"
          />
        </label>
        <label className="space-y-1">
          <span className="text-muted-foreground">Brand</span>
          <Input value={brand} onChange={(e) => setBrand(e.target.value)} className="h-8 text-xs" />
        </label>
        <label className="space-y-1">
          <span className="text-muted-foreground">Model</span>
          <Input value={modelNumber} onChange={(e) => setModelNumber(e.target.value)} className="h-8 text-xs" />
        </label>
        <label className="space-y-1">
          <span className="text-muted-foreground">Colour</span>
          <Input value={color} onChange={(e) => setColor(e.target.value)} className="h-8 text-xs" placeholder="—" />
        </label>
      </div>

      {definitions === undefined ? (
        <p className="text-muted-foreground">Save to see the details this product type asks for.</p>
      ) : definitions.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {definitions.map((d) => {
            const value = attributes[d.name] ?? '';
            const set = (v: string) => setAttributes((a) => ({ ...a, [d.name]: v }));
            return (
              <label key={d.name} className="space-y-1">
                <span className="text-muted-foreground">
                  {d.label}
                  {d.required && d.type !== 'checkbox' && <span className="text-warning"> *</span>}
                </span>
                {d.type === 'checkbox' ? (
                  <span className="flex h-8 items-center">
                    <input type="checkbox" checked={value === 'true'} onChange={(e) => set(e.target.checked ? 'true' : 'false')} />
                  </span>
                ) : d.type === 'select' && d.options.length > 0 ? (
                  <Select value={value} onChange={(e) => set(e.target.value)} className="h-8 text-xs">
                    <option value="">—</option>
                    {/* A value the lookup found that is not on the list is kept selectable. */}
                    {value && !d.options.includes(value) && <option value={value}>{value}</option>}
                    {d.options.map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </Select>
                ) : (
                  <Input
                    type={d.type === 'number' ? 'number' : 'text'}
                    value={value}
                    onChange={(e) => set(e.target.value)}
                    className="h-8 text-xs"
                  />
                )}
              </label>
            );
          })}
        </div>
      ) : (
        <p className="text-muted-foreground">This product type has no details set up.</p>
      )}

      {showImeis && (
        <div className="space-y-1">
          <span className="text-muted-foreground">
            IMEI per unit (this line only) — a dual-SIM handset’s two numbers separated by a comma
          </span>
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {imeis.map((text, n) => (
              <Input
                key={n}
                value={text}
                onChange={(e) => setImeis((list) => list.map((t, i) => (i === n ? e.target.value : t)))}
                placeholder={`Unit ${n + 1}`}
                className="h-8 font-mono text-xs"
              />
            ))}
          </div>
          {badImei && <p className="text-warning">An IMEI is normally 15 digits — check the ones that are not.</p>}
        </div>
      )}

      <label className="flex items-center gap-2">
        <input type="checkbox" checked={isDemoUnit} onChange={(e) => setIsDemoUnit(e.target.checked)} />
        Display piece (bought, not sold as new)
      </label>

      <div className="flex flex-wrap items-center gap-2 border-t pt-2">
        <Button size="xs" onClick={save}>
          <Check className="mr-1 h-3 w-3" /> Save
        </Button>
        <Button size="xs" variant="outline" onClick={onCancel}>
          <X className="mr-1 h-3 w-3" /> Cancel
        </Button>
        <span className="text-muted-foreground">
          {sameItemLines > 1
            ? `Category, brand, model and details apply to all ${sameItemLines} lines of this item in the sheet, and are remembered for later imports.`
            : 'Remembered for later imports of this item.'}
        </span>
      </div>
    </div>
  );
}
