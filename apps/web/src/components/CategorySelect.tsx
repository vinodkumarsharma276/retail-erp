import { createContext, useContext, useMemo, useState } from 'react';
import type { ProductCategory } from '@retailerp/shared-types';
import { AddCategoryDialog, type PurchaseMode } from './AddCategoryDialog';
import { Select } from './ui/select';
import { useCategoryTreeQuery } from '../hooks/useProducts';
import { useCanCheck } from '../hooks/usePermission';

/**
 * How a type added from here is bought, when the surrounding screen knows —
 * a purchase sheet without bills should not add types marked "with a bill",
 * which would hide them from the unbilled workflow. Provided once by the
 * screen rather than passed down through every table row.
 */
export const CategoryPurchaseModeContext = createContext<PurchaseMode | undefined>(undefined);

/** Every category with its full path, for choosing where a new one goes. */
export function allWithPaths(tree: ProductCategory[] | undefined): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  const walk = (nodes: ProductCategory[], trail: string[]) => {
    for (const node of nodes) {
      const path = [...trail, node.name];
      out.push({ id: node.id, label: path.join(' › ') });
      if (node.children?.length) walk(node.children, path);
    }
  };
  walk(tree ?? [], []);
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

/** The categories products are filed under (no sub-types), with full paths. */
function leavesWithPaths(tree: ProductCategory[] | undefined): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  const walk = (nodes: ProductCategory[], trail: string[]) => {
    for (const node of nodes) {
      const path = [...trail, node.name];
      if (!node.children?.length) out.push({ id: node.id, label: path.join(' › ') });
      else walk(node.children, path);
    }
  };
  walk(tree ?? [], []);
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

const ADD_NEW = '__add_new_category__';

interface CategorySelectProps {
  value: string | null;
  onChange: (categoryId: string | null) => void;
  /**
   * The choices, as "Family › Type" paths. Pass them when many of these sit
   * on one screen (a row each) so the tree is flattened once; left out, the
   * leaves of the tree are offered.
   */
  options?: Array<{ id: string; label: string }>;
  /**
   * Offer "Add a new category…" at the foot of the list. Shown only to
   * people allowed to create categories. Off for filters, where a missing
   * type means nothing was bought of it, not that one needs adding.
   */
  allowCreate?: boolean;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
}

/**
 * One dropdown for choosing a product type, sized for a table row or a
 * compact form. The many-level `CategoryCascader` suits a form with room for
 * it; this is the single-select for everywhere else.
 *
 * Both add a new type through the same `AddCategoryDialog` and the same
 * `['categories']` cache, so a type added on one screen is offered on every
 * other at once — categories are one list for the whole app.
 */
export function CategorySelect({
  value,
  onChange,
  options,
  allowCreate = false,
  placeholder = 'Choose a category…',
  className,
  disabled,
  id,
  'aria-label': ariaLabel,
}: CategorySelectProps) {
  const { data: tree } = useCategoryTreeQuery();
  const can = useCanCheck();
  const mayCreate = allowCreate && can('categories.create');
  const purchaseMode = useContext(CategoryPurchaseModeContext);
  const [adding, setAdding] = useState(false);
  // Until the refreshed list arrives, a type just added would leave the
  // dropdown showing nothing; it is offered from here in the meantime.
  const [justAdded, setJustAdded] = useState<{ id: string; label: string } | null>(null);

  const choices = useMemo(() => {
    const base = options ?? leavesWithPaths(tree);
    return justAdded && !base.some((choice) => choice.id === justAdded.id) ? [...base, justAdded] : base;
  }, [options, tree, justAdded]);

  return (
    <>
      <Select
        id={id}
        aria-label={ariaLabel}
        value={value ?? ''}
        disabled={disabled}
        className={className}
        onChange={(event) => {
          if (event.target.value === ADD_NEW) {
            setAdding(true);
            return;
          }
          onChange(event.target.value || null);
        }}
      >
        <option value="">{placeholder}</option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label}
          </option>
        ))}
        {mayCreate && <option value={ADD_NEW}>+ Add a new category…</option>}
      </Select>

      {adding && (
        <AddCategoryDialog
          parentChoices={allWithPaths(tree)}
          defaultPurchaseMode={purchaseMode}
          onClose={() => setAdding(false)}
          onUseExisting={(category) => {
            setAdding(false);
            onChange(category.id);
          }}
          onCreated={(category) => {
            setAdding(false);
            const label = allWithPaths(tree).find((c) => c.id === category.parentId)?.label;
            setJustAdded({ id: category.id, label: label ? `${label} › ${category.name}` : category.name });
            onChange(category.id);
          }}
        />
      )}
    </>
  );
}
