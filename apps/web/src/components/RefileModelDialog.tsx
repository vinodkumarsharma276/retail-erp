import { useState } from 'react';
import { X, Loader2, FolderInput } from 'lucide-react';
import { CategoryCascader } from './CategoryCascader';
import { useRefileModelMutation } from '../hooks/useProducts';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useToast } from '../stores/toast-store';

interface RefileModelDialogProps {
  brand: string;
  modelNumber: string;
  categoryId: string;
  /** Where it is filed now, as a path ("TV › LED TV"). */
  categoryLabel: string;
  onClose: () => void;
}

/**
 * File every unit of one model under another category.
 *
 * For an import that guessed a model's type wrong: one change moves every
 * unit of it — in stock, sold or transferred, in every shop this person
 * works in — writes a line in each unit's history, and corrects the stored
 * answer so the next purchase sheet files that model right.
 */
export function RefileModelDialog({ brand, modelNumber, categoryId, categoryLabel, onClose }: RefileModelDialogProps) {
  useEscapeKey(true, onClose);
  const toast = useToast();
  const refile = useRefileModelMutation();
  const [target, setTarget] = useState<string | undefined>();

  const error = refile.error as any;
  const errorMessage = error
    ? error?.response?.data?.error ?? error?.message ?? 'Could not change the category.'
    : null;

  const save = () => {
    if (!target) return;
    refile.mutate(
      { fromCategoryId: categoryId, toCategoryId: target, brand, modelNumber },
      {
        onSuccess: (result) => {
          toast.success(
            `Moved ${result.moved} unit${result.moved === 1 ? '' : 's'} of ${brand} ${modelNumber}.` +
              (result.remembered > 0 ? ' Future purchase sheets will file it there too.' : ''),
          );
          onClose();
        },
      },
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
      <div className="flex w-full max-w-xl flex-col rounded-lg border bg-card shadow-xl">
        <div className="flex items-start justify-between border-b px-5 py-4">
          <div>
            <h2 className="text-lg font-semibold">Change category</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {brand} {modelNumber} — now under {categoryLabel}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 px-5 py-4">
          <CategoryCascader onCategorySelect={(id) => { setTarget(id); refile.reset(); }} allowCreate />
          <p className="text-xs text-muted-foreground">
            Every unit of this model moves — in stock, sold or transferred, in every shop you work in —
            and each unit's history records the change. Its details filled in for the old category stay
            with the unit.
          </p>
          {errorMessage && <p className="text-sm text-destructive">{errorMessage}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <button
            onClick={onClose}
            className="rounded-md border px-4 py-2 text-sm text-muted-foreground hover:bg-muted"
          >
            Cancel
          </button>
          <button
            onClick={save}
            disabled={!target || target === categoryId || refile.isPending}
            className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {refile.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderInput className="h-4 w-4" />}
            Move every unit
          </button>
        </div>
      </div>
    </div>
  );
}
