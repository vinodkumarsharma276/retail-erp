import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Building2, CheckCircle2, Link2, Loader2, X } from 'lucide-react';
import type { PurchaseImportPreviewInvoice } from '@retailerp/shared-types';
import { duplicateFieldLabel, guessCityFromAddress, type DuplicateReport } from '@retailerp/shared-utils';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { INDIAN_STATES, prefillState } from '../../components/DistributorForm';
import { useCheckDistributorDuplicates, useCreateDistributorMutation } from '../../hooks/useDistributors';
import { useEscapeKey } from '../../hooks/useEscapeKey';

/** A supplier the sheet names that is not on file, with how many invoices it is on. */
export interface SupplierToAdd {
  distributor: PurchaseImportPreviewInvoice['distributor'];
  invoices: number;
}

interface Draft {
  companyName: string;
  gstNumber: string;
  panNumber: string;
  phone: string;
  addressLine1: string;
  city: string;
  state: string;
  pincode: string;
}

type Outcome = { ok: true; id: string; linked?: boolean } | { ok: false; error: string };

/** The first mobile number in whatever the sheet put in the phone column. */
const firstPhone = (raw: string) => raw.replace(/[^\d]/g, ' ').match(/[6-9]\d{9}/)?.[0] ?? (raw.replace(/\D/g, '').slice(-10) || '');

function draftOf(d: SupplierToAdd['distributor']): Draft {
  const s = d.sheetDetails;
  return {
    companyName: d.name,
    gstNumber: d.gstNumber ?? '',
    panNumber: s.panNumber,
    phone: firstPhone(s.phone),
    addressLine1: s.address.slice(0, 255),
    city: s.city || guessCityFromAddress(s.address),
    state: prefillState({ state: s.state, gstNumber: d.gstNumber ?? '' }),
    pincode: s.pincode.replace(/\D/g, '').slice(0, 6),
  };
}

/** What stops a row being added, field by field. */
function missing(d: Draft): string[] {
  const out: string[] = [];
  if (!d.companyName.trim()) out.push('name');
  if (!d.addressLine1.trim()) out.push('address');
  if (!d.city.trim()) out.push('city');
  if (!d.state) out.push('state');
  if (!/^\d{6}$/.test(d.pincode)) out.push('6-digit PIN');
  if (d.phone && d.phone.length < 10) out.push('10-digit phone');
  return out;
}

/**
 * Add the sheet's new suppliers in one go. Every row is filled from the sheet
 * and can be corrected; the same duplicate check as the single add form runs
 * over the whole list first (against this shop's suppliers and each other):
 * a GSTIN, PAN or phone already on file blocks a row — link it instead — and
 * a similar name has to be ticked on purpose. Each one added is linked to all
 * of its invoices in the sheet.
 */
export function ImportSuppliersDialog({
  suppliers,
  onLink,
  onAdded,
  onClose,
}: {
  suppliers: SupplierToAdd[];
  /** Use a supplier on file for this sheet supplier instead of adding one. */
  onLink: (sheetKey: string, distributorId: string) => void;
  /** Suppliers created: sheet key → new distributor id. */
  onAdded: (created: Record<string, string>) => void;
  onClose: () => void;
}) {
  useEscapeKey(true, onClose);
  const check = useCheckDistributorDuplicates();
  const create = useCreateDistributorMutation();
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(suppliers.map((s) => [s.distributor.sheetKey, draftOf(s.distributor)])),
  );
  const [reports, setReports] = useState<Record<string, DuplicateReport>>({});
  const [checked, setChecked] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Similar names the person confirmed are different suppliers. */
  const [confirmedSimilar, setConfirmedSimilar] = useState<Set<string>>(new Set());
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [adding, setAdding] = useState(false);
  const [progress, setProgress] = useState(0);

  const keys = suppliers.map((s) => s.distributor.sheetKey);
  const byKey = useMemo(() => new Map(suppliers.map((s) => [s.distributor.sheetKey, s])), [suppliers]);

  /** The duplicate check over the given rows, keyed back to the sheet supplier. */
  const runCheck = async (forKeys: string[]) => {
    const list = await check.mutateAsync(
      forKeys.map((key, i) => ({
        rowNumber: i + 1,
        companyName: drafts[key].companyName.trim(),
        phone: drafts[key].phone || null,
        gstNumber: drafts[key].gstNumber || null,
        panNumber: drafts[key].panNumber || null,
      })),
    );
    const next: Record<string, DuplicateReport> = {};
    list.forEach((r, i) => {
      next[forKeys[r.rowNumber ? r.rowNumber - 1 : i]] = r;
    });
    return next;
  };

  // Check the whole list once on opening, and pre-tick only the clean rows.
  useEffect(() => {
    void runCheck(keys)
      .then((found) => {
        setReports(found);
        setSelected(new Set(keys.filter((k) => {
          const r = found[k];
          return !r?.clashes.length && !r?.similar.length && !byKey.get(k)!.distributor.lookAlikes.length && missing(drafts[k]).length === 0;
        })));
      })
      .catch(() => setSelected(new Set(keys.filter((k) => missing(drafts[k]).length === 0))))
      .finally(() => setChecked(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const blocked = (key: string) => (reports[key]?.clashes.length ?? 0) > 0;
  const warned = (key: string) =>
    ((reports[key]?.similar.length ?? 0) > 0 || byKey.get(key)!.distributor.lookAlikes.length > 0) && !confirmedSimilar.has(key);
  const done = (key: string) => outcomes[key]?.ok === true;
  const selectable = (key: string) => !blocked(key) && !done(key);
  const open = keys.filter((k) => !done(k));
  const allSelected = open.filter(selectable).length > 0 && open.filter(selectable).every((k) => selected.has(k));
  const toAdd = [...selected].filter((k) => byKey.has(k) && selectable(k));
  const notReady = toAdd.filter((k) => missing(drafts[k]).length > 0 || warned(k));

  const edit = (key: string, field: keyof Draft, value: string) => {
    setDrafts((d) => ({ ...d, [key]: { ...d[key], [field]: value } }));
    // Identity fields changed: the earlier check no longer speaks for this row.
    if (field === 'companyName' || field === 'gstNumber' || field === 'panNumber' || field === 'phone') {
      setReports((r) => {
        const next = { ...r };
        delete next[key];
        return next;
      });
    }
  };
  const toggle = (key: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  /** Use a supplier on file instead; the row is done. */
  const link = (key: string, distributorId: string) => {
    onLink(key, distributorId);
    setOutcomes((o) => ({ ...o, [key]: { ok: true, id: distributorId, linked: true } }));
    toggle(key, false);
  };

  const addSelected = async () => {
    if (toAdd.length === 0 || notReady.length > 0) return;
    setAdding(true);
    try {
      // Check again: names may have been edited, and rows check each other.
      const fresh = await runCheck(toAdd);
      setReports((r) => ({ ...r, ...fresh }));
      const nowBlocked = toAdd.filter((k) => fresh[k]?.clashes.length);
      const nowWarned = toAdd.filter((k) => fresh[k]?.similar.length && !confirmedSimilar.has(k));
      if (nowBlocked.length || nowWarned.length) return;

      const created: Record<string, string> = {};
      setProgress(0);
      for (const key of toAdd) {
        const d = drafts[key];
        try {
          const saved = await create.mutateAsync({
            companyName: d.companyName.trim(),
            contactPerson: d.companyName.trim(),
            phone: d.phone,
            gstNumber: d.gstNumber || undefined,
            panNumber: d.panNumber || undefined,
            addressLine1: d.addressLine1.trim(),
            city: d.city.trim(),
            state: d.state,
            pincode: d.pincode,
          });
          created[key] = saved.id;
          setOutcomes((o) => ({ ...o, [key]: { ok: true, id: saved.id } }));
        } catch (error) {
          const e = error as { response?: { data?: { error?: string } } };
          setOutcomes((o) => ({ ...o, [key]: { ok: false, error: e.response?.data?.error ?? 'Could not save' } }));
        }
        setProgress((p) => p + 1);
      }
      if (Object.keys(created).length > 0) onAdded(created);
      setSelected(new Set());
    } finally {
      setAdding(false);
    }
  };

  const addedCount = keys.filter((k) => outcomes[k]?.ok && !(outcomes[k] as { linked?: boolean }).linked).length;
  const field = 'h-8 text-xs';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex max-h-[92vh] w-full max-w-[1400px] flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2 font-semibold">
            <Building2 className="h-4 w-4 text-primary" />
            Add new distributors from this sheet ({suppliers.length})
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="border-b bg-info/5 px-4 py-2 text-xs text-muted-foreground">
          Filled in from the sheet — the city is worked out from the address, so check it. Tick the ones to add, or untick
          any you want to handle on their own. The usual checks run first: a GSTIN, PAN or phone already on file in this
          shop blocks a row (link it to that supplier instead), and a similar name needs a tick to say it really is a
          different supplier. Each one added is linked to all of its invoices in the sheet.
        </p>

        <div className="flex-1 overflow-auto">
          {!checked ? (
            <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Checking these against your distributors…
            </div>
          ) : (
            <table className="w-full min-w-[1200px] text-sm">
              <thead className="sticky top-0 z-10 bg-subtle text-left text-xs text-muted-foreground">
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select all"
                      checked={allSelected}
                      disabled={adding}
                      onChange={(e) => setSelected(e.target.checked ? new Set(open.filter(selectable)) : new Set())}
                    />
                  </th>
                  <th className="px-2 py-2 font-medium">Company name</th>
                  <th className="px-2 py-2 font-medium">GSTIN</th>
                  <th className="px-2 py-2 font-medium">Phone</th>
                  <th className="px-2 py-2 font-medium">Address</th>
                  <th className="px-2 py-2 font-medium">City</th>
                  <th className="px-2 py-2 font-medium">State</th>
                  <th className="px-2 py-2 font-medium">PIN</th>
                  <th className="px-2 py-2 font-medium">Invoices</th>
                </tr>
              </thead>
              <tbody>
                {suppliers.map(({ distributor: sup, invoices }) => {
                  const key = sup.sheetKey;
                  const d = drafts[key];
                  const report = reports[key];
                  const outcome = outcomes[key];
                  const lacking = missing(d);
                  const lookAlikes = sup.lookAlikes;
                  const similar = report?.similar ?? [];
                  const locked = adding || done(key);
                  return (
                    <tr key={key} className={cn('border-b align-top', done(key) && 'bg-success-muted/40', blocked(key) && 'bg-destructive/5')}>
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          aria-label={`Add ${d.companyName}`}
                          checked={selected.has(key) && selectable(key)}
                          disabled={!selectable(key) || adding}
                          onChange={(e) => toggle(key, e.target.checked)}
                        />
                      </td>
                      <td className="min-w-[14rem] px-2 py-2">
                        <Input className={field} value={d.companyName} disabled={locked} onChange={(e) => edit(key, 'companyName', e.target.value)} />
                        {outcome?.ok && <p className="mt-1 flex items-center gap-1 text-xs text-success"><CheckCircle2 className="h-3 w-3" /> {outcome.linked ? 'Linked to the supplier on file' : 'Added and linked'}</p>}
                        {outcome && !outcome.ok && <p className="mt-1 text-xs text-destructive">{(outcome as { error: string }).error}</p>}
                        {!done(key) && report?.clashes.map((c) => (
                          <p key={c.field} className="mt-1 text-xs text-destructive">
                            {c.existingId.startsWith('candidate:')
                              ? `Same ${duplicateFieldLabel(c.field)} as another row in this list (${c.existingName}).`
                              : <>The {duplicateFieldLabel(c.field)} {c.value} already belongs to <b>{c.existingName}</b>.{' '}
                                  <button type="button" className="inline-flex items-center gap-0.5 underline" onClick={() => link(key, c.existingId)}>
                                    <Link2 className="h-3 w-3" /> Use that supplier
                                  </button></>}
                          </p>
                        ))}
                        {!done(key) && !blocked(key) && (similar.length > 0 || lookAlikes.length > 0) && (
                          <div className="mt-1 space-y-0.5 text-xs text-warning">
                            {lookAlikes.map((l) => (
                              <p key={l.id} className="flex flex-wrap items-center gap-1">
                                <AlertTriangle className="h-3 w-3" /> Looks like <b>{l.name}</b> ({l.reasons.join('; ')})
                                <button type="button" className="inline-flex items-center gap-0.5 underline" onClick={() => link(key, l.id)}>
                                  <Link2 className="h-3 w-3" /> Same supplier
                                </button>
                              </p>
                            ))}
                            {similar.filter((s) => !lookAlikes.some((l) => l.id === s.existingId)).map((s) => (
                              <p key={s.existingId} className="flex flex-wrap items-center gap-1">
                                <AlertTriangle className="h-3 w-3" /> Similar to <b>{s.existingName}</b>
                                {!s.existingId.startsWith('candidate:') && (
                                  <button type="button" className="inline-flex items-center gap-0.5 underline" onClick={() => link(key, s.existingId)}>
                                    <Link2 className="h-3 w-3" /> Same supplier
                                  </button>
                                )}
                              </p>
                            ))}
                            <label className="flex items-center gap-1 text-foreground">
                              <input
                                type="checkbox"
                                checked={confirmedSimilar.has(key)}
                                disabled={locked}
                                onChange={(e) => setConfirmedSimilar((s) => {
                                  const next = new Set(s);
                                  if (e.target.checked) next.add(key);
                                  else next.delete(key);
                                  return next;
                                })}
                              />
                              It is a different supplier — add it
                            </label>
                          </div>
                        )}
                        {!done(key) && lacking.length > 0 && (
                          <p className="mt-1 text-xs text-destructive">Needs {lacking.join(', ')}.</p>
                        )}
                      </td>
                      <td className="w-40 px-2 py-2">
                        <Input className={field} value={d.gstNumber} disabled={locked} onChange={(e) => edit(key, 'gstNumber', e.target.value.toUpperCase())} />
                      </td>
                      <td className="w-32 px-2 py-2">
                        <Input className={field} value={d.phone} disabled={locked} onChange={(e) => edit(key, 'phone', e.target.value.replace(/\D/g, '').slice(0, 15))} />
                      </td>
                      <td className="min-w-[16rem] px-2 py-2">
                        <Input className={field} value={d.addressLine1} disabled={locked} onChange={(e) => edit(key, 'addressLine1', e.target.value)} title={d.addressLine1} />
                      </td>
                      <td className="w-36 px-2 py-2">
                        <Input className={cn(field, !d.city && 'border-destructive')} value={d.city} disabled={locked} onChange={(e) => edit(key, 'city', e.target.value)} />
                      </td>
                      <td className="w-40 px-2 py-2">
                        <Select className={cn(field, !d.state && 'border-destructive')} value={d.state} disabled={locked} onChange={(e) => edit(key, 'state', e.target.value)}>
                          <option value="">State…</option>
                          {INDIAN_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
                        </Select>
                      </td>
                      <td className="w-24 px-2 py-2">
                        <Input className={cn(field, !/^\d{6}$/.test(d.pincode) && 'border-destructive')} value={d.pincode} disabled={locked} onChange={(e) => edit(key, 'pincode', e.target.value.replace(/\D/g, '').slice(0, 6))} />
                      </td>
                      <td className="px-2 py-2 text-xs text-muted-foreground">{invoices}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3">
          <span className="mr-auto text-sm text-muted-foreground">
            {adding
              ? `Adding ${progress} of ${toAdd.length}…`
              : `${toAdd.length} selected${addedCount ? ` · ${addedCount} added` : ''}${notReady.length ? ` · ${notReady.length} selected still need details or a "different supplier" tick` : ''}`}
          </span>
          <Button variant="outline" onClick={onClose} disabled={adding}>{keys.some(done) ? 'Done' : 'Cancel'}</Button>
          <Button onClick={() => void addSelected()} disabled={!checked || toAdd.length === 0 || notReady.length > 0 || adding} loading={adding}>
            Add {toAdd.length} distributor{toAdd.length === 1 ? '' : 's'}
          </Button>
        </div>
      </div>
    </div>
  );
}
