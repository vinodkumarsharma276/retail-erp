import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Pencil, Store, X } from 'lucide-react';
import { rolesApi, type ShopRecord } from '../../api/roles-api';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { RefreshButton } from '../../components/ui/refresh-button';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { usePermission } from '../../hooks/usePermission';
import { apiErrorText } from '../../lib/api-error';
import { useShopStore } from '../../stores/shop-store';
import { useToastStore } from '../../stores/toast-store';

/** The details of each shop, as printed on its invoices. */
export function ShopsPage() {
  const shopsQ = useQuery({ queryKey: ['shops', 'manage'], queryFn: rolesApi.listShopDetails });
  const [editing, setEditing] = useState<ShopRecord | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Shops</h2>
          <p className="text-sm text-muted-foreground">Name, GST number, address and bank details, as printed on invoices.</p>
        </div>
        <RefreshButton onRefresh={() => shopsQ.refetch()} />
      </div>

      <div className="overflow-x-auto rounded-md border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr className="border-b">
              {['Shop', 'GST number', 'City', 'Phone', ''].map((heading) => (
                <th key={heading} className="px-3 py-2 text-left font-medium">
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {shopsQ.data?.map((shop) => (
              <tr key={shop.id} className="hover:bg-accent/50">
                <td className="px-3 py-2">
                  <span className="font-medium">{shop.name}</span>{' '}
                  <span className="text-xs text-muted-foreground">{shop.code}</span>
                  {!shop.isActive && (
                    <Badge className="ml-2" tone="neutral">
                      Inactive
                    </Badge>
                  )}
                </td>
                <td className="px-3 py-2 font-mono text-xs">{shop.gstNumber}</td>
                <td className="px-3 py-2">{shop.city}</td>
                <td className="px-3 py-2 text-muted-foreground">{shop.phone}</td>
                <td className="px-3 py-2 text-right">
                  <span title={shop.access.edit ? undefined : 'Only an Owner can change a shop you do not have yourself'}>
                    <Button
                      variant="outline"
                      size="sm"
                      icon={<Pencil className="h-3.5 w-3.5" />}
                      disabled={!shop.access.edit}
                      aria-label={`Edit ${shop.name}`}
                      onClick={() => setEditing(shop)}
                    >
                      Edit
                    </Button>
                  </span>
                </td>
              </tr>
            ))}
            {!shopsQ.data && (
              <tr>
                <td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">
                  {shopsQ.isError ? (
                    "Couldn't load the shops. Use Refresh to try again."
                  ) : (
                    <Loader2 className="mx-auto h-5 w-5 animate-spin text-primary" />
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {editing && <ShopFormDialog key={editing.id} shop={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

type Field = keyof Omit<ShopRecord, 'id' | 'code' | 'isActive' | 'access'>;

const DETAILS: Array<{ field: Field; label: string; optional?: boolean; wide?: boolean; max: number }> = [
  { field: 'name', label: 'Shop name', wide: true, max: 200 },
  { field: 'gstNumber', label: 'GST number', max: 15 },
  { field: 'panNumber', label: 'PAN', max: 10 },
  { field: 'addressLine1', label: 'Address', wide: true, max: 255 },
  { field: 'addressLine2', label: 'Address line 2', optional: true, wide: true, max: 255 },
  { field: 'city', label: 'City', max: 100 },
  { field: 'state', label: 'State', max: 100 },
  { field: 'pincode', label: 'Pincode', max: 6 },
  { field: 'phone', label: 'Phone', max: 200 },
  { field: 'email', label: 'Email', optional: true, max: 255 },
  { field: 'logoUrl', label: 'Logo web address', optional: true, max: 500 },
];
const BANK: typeof DETAILS = [
  { field: 'bankName', label: 'Bank name', optional: true, max: 200 },
  { field: 'bankBranch', label: 'Branch', optional: true, max: 200 },
  { field: 'bankAccountNumber', label: 'Account number', optional: true, max: 20 },
  { field: 'bankIfsc', label: 'IFSC', optional: true, max: 11 },
];

function ShopFormDialog({ shop, onClose }: { shop: ShopRecord; onClose: () => void }) {
  useEscapeKey(true, onClose);
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.addToast);
  // Without this permission the server leaves the bank details out, so a blank
  // box here would not mean there are none.
  const canSeeBank = usePermission('shops.view_bank_details');
  const fields = canSeeBank ? [...DETAILS, ...BANK] : DETAILS;
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>(() =>
    Object.fromEntries(fields.map(({ field }) => [field, shop[field] ?? ''])),
  );

  const changes = useMemo(() => {
    const out: Partial<Record<Field, string | null>> = {};
    for (const { field, optional } of fields) {
      const next = draft[field]?.trim() ?? '';
      if (next !== (shop[field] ?? '')) out[field] = next || !optional ? next : null;
    }
    return out;
  }, [draft, fields, shop]);
  const missing = fields.some(({ field, optional }) => !optional && !draft[field]?.trim());

  const save = useMutation({
    mutationFn: () => rolesApi.updateShop(shop.id, changes),
    onSuccess: (saved) => {
      const store = useShopStore.getState();
      if (store.currentShopId === shop.id) store.setShop(shop.id, saved.name, shop.code);
      qc.invalidateQueries({ queryKey: ['shops'] });
      qc.invalidateQueries({ queryKey: ['auth'] });
      qc.invalidateQueries({ queryKey: ['rbac'] });
      toast({ type: 'success', message: `${saved.name} updated` });
      onClose();
    },
  });

  const box = ({ field, label, optional, wide, max }: (typeof DETAILS)[number]) => (
    <div key={field} className={wide ? 'sm:col-span-2' : undefined}>
      <Label htmlFor={`shop-${field}`}>
        {label}
        {optional ? ' (optional)' : ''}
      </Label>
      <Input
        id={`shop-${field}`}
        value={draft[field] ?? ''}
        maxLength={max}
        onChange={(e) => setDraft((prev) => ({ ...prev, [field]: e.target.value }))}
      />
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="shop-form-title"
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h3 id="shop-form-title" className="flex items-center gap-2 font-semibold">
            <Store className="h-4 w-4 text-primary" /> Edit {shop.name}
          </h3>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-muted">
            <X className="h-4 w-4" />
          </button>
        </div>
        <form
          className="space-y-5 overflow-y-auto p-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">{DETAILS.map(box)}</div>
          {canSeeBank && (
            <div>
              <h4 className="mb-2 text-sm font-semibold">Bank details</h4>
              <div className="grid gap-4 sm:grid-cols-2">{BANK.map(box)}</div>
            </div>
          )}
          {save.isError && (
            <p role="alert" className="text-sm text-destructive">
              {apiErrorText(save.error, 'Could not save. Please try again.')}
            </p>
          )}
          <div className="flex justify-end gap-2 border-t border-border pt-4">
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={missing || Object.keys(changes).length === 0} loading={save.isPending}>
              Save
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
