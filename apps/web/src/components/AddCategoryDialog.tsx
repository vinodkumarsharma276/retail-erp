import { useMemo, useState } from 'react';
import { X, FolderPlus, Loader2, AlertTriangle } from 'lucide-react';
import type { ProductCategory } from '@retailerp/shared-types';
import { sameCategoryName } from '@retailerp/shared-utils';
import { slugify, useCategoryTreeQuery, useCreateCategoryMutation } from '../hooks/useProducts';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Select } from './ui/select';
import { Label } from './ui/label';

export type PurchaseMode = 'billed' | 'unbilled' | 'both';

/** Whatever the server said went wrong, or a plain fallback. */
function errorText(error: unknown): string {
  const e = error as { response?: { data?: { error?: string; message?: string } }; message?: string };
  return e?.response?.data?.error ?? e?.response?.data?.message ?? e?.message ?? 'Something went wrong.';
}

interface AddCategoryDialogProps {
  /** Categories this one may be filed under. Empty means top level only. */
  parentChoices?: Array<{ id: string; label: string }>;
  /** Pre-selected parent; the user can still change it unless locked. */
  parentId?: string | null;
  /** Hide the parent picker when the caller has already settled it. */
  lockParent?: boolean;
  /** How goods of this type arrive, when the caller knows. */
  defaultPurchaseMode?: PurchaseMode;
  /** Seeds the name from whatever the user had already typed. */
  initialName?: string;
  onCreated: (category: ProductCategory) => void;
  /**
   * Take a category already on the list instead of adding a new one. When
   * given, a name that is already there (under the same or another name)
   * offers "Use …"; without it the dialog only warns, for a caller where
   * an existing category would not do what it needs.
   */
  onUseExisting?: (category: ProductCategory) => void;
  /** Also ask for the tax (HSN) code, where the type itself is being set up. */
  askHsnCode?: boolean;
  onClose: () => void;
}

export const MODE_LABELS: Array<{ value: PurchaseMode; label: string; hint: string }> = [
  { value: 'billed', label: 'With a bill', hint: 'Arrives on a supplier invoice, with tax.' },
  { value: 'unbilled', label: 'Without a bill', hint: 'No supplier invoice; the shop numbers it itself.' },
  { value: 'both', label: 'Either way', hint: 'Sometimes billed, sometimes not.' },
];

/**
 * Add a product type without leaving the form you are filling in.
 *
 * The shop takes on a kind of goods it has never sold before while a
 * purchase is being booked in, and sending someone to Settings and back
 * loses the half-filled form. How it is bought is asked here because a type
 * bought without a bill is invisible to that workflow until it is marked,
 * and nothing else in the app could say so.
 */
export function AddCategoryDialog({
  parentChoices = [],
  parentId: initialParentId = null,
  lockParent = false,
  defaultPurchaseMode = 'billed',
  initialName = '',
  onCreated,
  onUseExisting,
  askHsnCode = false,
  onClose,
}: AddCategoryDialogProps) {
  const [name, setName] = useState(initialName);
  const [parentId, setParentId] = useState<string>(initialParentId ?? '');
  const [mode, setMode] = useState<PurchaseMode>(defaultPurchaseMode);
  const [hsnCode, setHsnCode] = useState('');
  const create = useCreateCategoryMutation();
  const { data: tree, refetch: refetchTree } = useCategoryTreeQuery();

  // The same product type may already be on the list, spelt the same or
  // under another name — an "Almirah" is the shop's "Furniture › Wardrobe".
  // Adding it again splits one type's stock across two categories, which is
  // how that duplicate was made before. Checked against the whole list, not
  // only the parent chosen, since a synonym can sit anywhere.
  const existing = useMemo(() => {
    const typed = name.trim();
    if (!typed) return null;
    let found: { category: ProductCategory; path: string } | null = null;
    const walk = (nodes: ProductCategory[], trail: string[]) => {
      for (const node of nodes) {
        if (found) return;
        const path = [...trail, node.name];
        if (sameCategoryName(node.name, typed)) found = { category: node, path: path.join(' › ') };
        else if (node.children?.length) walk(node.children, path);
      }
    };
    walk(tree ?? [], []);
    return found as { category: ProductCategory; path: string } | null;
  }, [name, tree]);
  useEscapeKey(true, onClose);

  const slug = useMemo(() => slugify(name), [name]);
  const parentLabel = parentChoices.find((choice) => choice.id === initialParentId)?.label;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || !slug) return;
    create.mutate(
      {
        name: trimmed,
        slug,
        parentId: parentId || null,
        // Nothing is filed under it yet, so it is where products go.
        isLeaf: true,
        purchaseModes: mode,
        hsnCode: hsnCode.trim() || undefined,
        // The match is on screen beside a button that says so.
        allowSimilar: existing ? true : undefined,
      },
      // The server knows of a type this list doesn't: show it, so the user can choose.
      { onSuccess: onCreated, onError: () => void refetchTree() },
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex w-full max-w-lg flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2 font-semibold">
            <FolderPlus className="h-4 w-4 text-primary" />
            New product type
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={submit} className="space-y-4 p-4">
          <div>
            <Label htmlFor="new-category-name">
              Name <span className="text-destructive">*</span>
            </Label>
            <Input
              id="new-category-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Office Chair"
              autoFocus
            />
            {slug && <p className="mt-1 text-xs text-muted-foreground">Filed as {slug}</p>}
            {existing && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
                <span>
                  Already on the list as <span className="font-medium">{existing.path}</span>.
                </span>
                {onUseExisting && (
                  <Button type="button" size="xs" onClick={() => onUseExisting(existing.category)}>
                    Use {existing.path}
                  </Button>
                )}
              </div>
            )}
          </div>

          {lockParent ? (
            parentLabel && (
              <p className="text-sm text-muted-foreground">
                Goes under <span className="font-medium text-foreground">{parentLabel}</span>.
              </p>
            )
          ) : (
            <div>
              <Label htmlFor="new-category-parent">Goes under</Label>
              <Select
                id="new-category-parent"
                value={parentId}
                onChange={(event) => setParentId(event.target.value)}
              >
                <option value="">Nothing — it stands on its own</option>
                {parentChoices.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.label}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div>
            <Label htmlFor="new-category-mode">How is it bought?</Label>
            <Select
              id="new-category-mode"
              value={mode}
              onChange={(event) => setMode(event.target.value as PurchaseMode)}
            >
              {MODE_LABELS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-xs text-muted-foreground">
              {MODE_LABELS.find((option) => option.value === mode)?.hint}
            </p>
          </div>

          {askHsnCode && (
            <div>
              <Label htmlFor="new-category-hsn">HSN code (optional)</Label>
              <Input
                id="new-category-hsn"
                value={hsnCode}
                onChange={(event) => setHsnCode(event.target.value)}
                placeholder="e.g. 8528"
                maxLength={8}
              />
            </div>
          )}

          {create.isError && (
            <p className="text-sm text-destructive">{errorText(create.error)}</p>
          )}

          <div className="flex justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>
              {create.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              {existing ? 'Add it anyway' : 'Add type'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
