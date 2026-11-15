import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { cn } from '../../lib/utils';

/**
 * Reload what is on screen without reloading the page.
 *
 * Fetched data is kept for a few minutes and isn't refetched when the tab regains focus, so
 * changes made elsewhere (another person, another tab) don't show until a refresh. By default this
 * refetches every query currently in use — the table and the totals and counts around it together —
 * while filters, page and sort stay as they are. Pass `onRefresh` to reload something narrower.
 */
export function RefreshButton({
  onRefresh,
  label = 'Refresh',
  className,
}: {
  onRefresh?: () => Promise<unknown> | void;
  label?: string;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await (onRefresh ? onRefresh() : queryClient.refetchQueries({ type: 'active' }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void refresh()}
      disabled={busy}
      title="Reload this data"
      aria-label={label}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium',
        'text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-70',
        className,
      )}
    >
      <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} />
      {label}
    </button>
  );
}
