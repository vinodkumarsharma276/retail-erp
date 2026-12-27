import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Eye, EyeOff, UserPlus, UserPen, X } from 'lucide-react';
import { rolesApi, type AssignableShop, type RoleSummary, type UserSummary } from '../../api/roles-api';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Select } from '../../components/ui/select';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { apiErrorText } from '../../lib/api-error';
import { useToastStore } from '../../stores/toast-store';

const MIN_PASSWORD = 8;

interface UserFormDialogProps {
  /** The person being edited; left out to add someone new. */
  user?: UserSummary;
  roles: RoleSummary[];
  shops: AssignableShop[];
  onClose: () => void;
  /** Called with the first password, so it can be shown once to hand over. */
  onCreated: (result: { username: string; password: string }) => void;
}

/**
 * Add someone, or change their name and contact details. Role, shops and
 * password of an existing person are changed from the list, where each has
 * its own permission.
 */
export function UserFormDialog({ user, roles, shops, onClose, onCreated }: UserFormDialogProps) {
  useEscapeKey(true, onClose);
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.addToast);

  const [fullName, setFullName] = useState(user?.fullName ?? '');
  const [username, setUsername] = useState(user?.username ?? '');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [mobileOnly, setMobileOnly] = useState(user?.isMobileOnly ?? false);
  const [roleId, setRoleId] = useState('');
  // In the order ticked: the first is the shop they sign in to.
  const [shopIds, setShopIds] = useState<string[]>([]);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const givable = roles.filter((role) => role.isActive && role.access.handOut);

  const save = useMutation({
    mutationFn: async () => {
      const details = { fullName, phone, email: email.trim() || null, isMobileOnly: mobileOnly };
      if (user) await rolesApi.updateUser(user.id, details);
      else await rolesApi.createUser({ ...details, username, password, roleId, shopIds });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['rbac', 'users'] });
      qc.invalidateQueries({ queryKey: ['rbac', 'roles'] });
      toast({ type: 'success', message: user ? 'User updated' : 'User added' });
      if (user) onClose();
      else onCreated({ username: username.trim(), password: password.trim() });
    },
  });

  const ready =
    fullName.trim() &&
    phone.trim() &&
    (user || (username.trim().length >= 3 && password.trim().length >= MIN_PASSWORD && roleId && shopIds.length > 0));

  const chooseRole = (id: string) => {
    setRoleId(id);
    // The standard Employee role works only in the phone app.
    setMobileOnly(givable.find((role) => role.id === id)?.code === 'employee');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-form-title"
        className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h3 id="user-form-title" className="flex items-center gap-2 font-semibold">
            {user ? <UserPen className="h-4 w-4 text-primary" /> : <UserPlus className="h-4 w-4 text-primary" />}
            {user ? `Edit @${user.username}` : 'New user'}
          </h3>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-muted">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          className="space-y-4 overflow-y-auto p-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) save.mutate();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Label htmlFor="user-full-name">Full name</Label>
              <Input id="user-full-name" value={fullName} onChange={(e) => setFullName(e.target.value)} maxLength={200} autoFocus />
            </div>
            <div>
              <Label htmlFor="user-phone">Phone</Label>
              <Input id="user-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={15} />
            </div>
            <div>
              <Label htmlFor="user-email">Email (optional)</Label>
              <Input id="user-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={255} />
            </div>

            {!user && (
              <>
                <div>
                  <Label htmlFor="user-username">Username</Label>
                  <Input
                    id="user-username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value.replace(/\s/g, ''))}
                    maxLength={100}
                    autoComplete="off"
                  />
                </div>
                <div>
                  <Label htmlFor="user-password">First password</Label>
                  <div className="relative">
                    <Input
                      id="user-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="pr-9"
                      autoComplete="new-password"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((shown) => !shown)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">At least {MIN_PASSWORD} characters.</p>
                </div>
                <div className="sm:col-span-2">
                  <Label htmlFor="user-role">Role</Label>
                  <Select id="user-role" value={roleId} onChange={(e) => chooseRole(e.target.value)}>
                    <option value="">Choose a role…</option>
                    {givable.map((role) => (
                      <option key={role.id} value={role.id}>
                        {role.name}
                      </option>
                    ))}
                  </Select>
                </div>
                <fieldset className="sm:col-span-2">
                  <legend className="text-sm font-medium">Shops</legend>
                  <div className="mt-1 grid gap-1 rounded-md border p-2 sm:grid-cols-2">
                    {shops.map((shop) => (
                      <label
                        key={shop.id}
                        title={shop.canAssign ? undefined : 'Only an Owner can give a shop you do not have yourself'}
                        className={`flex items-center gap-2 rounded px-2 py-1.5 text-sm ${shop.canAssign ? 'cursor-pointer hover:bg-accent/50' : 'opacity-50'}`}
                      >
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          checked={shopIds.includes(shop.id)}
                          disabled={!shop.canAssign}
                          onChange={(e) =>
                            setShopIds((ids) => (e.target.checked ? [...ids, shop.id] : ids.filter((id) => id !== shop.id)))
                          }
                        />
                        <span className="min-w-0 flex-1 truncate">{shop.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {shopIds.length > 1 && shopIds[0] === shop.id ? 'signs in here' : shop.code}
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              </>
            )}

            <label className="flex items-start gap-2 text-sm sm:col-span-2">
              <input type="checkbox" className="mt-0.5 h-4 w-4" checked={mobileOnly} onChange={(e) => setMobileOnly(e.target.checked)} />
              <span>
                Phone app only
                <span className="block text-xs text-muted-foreground">They cannot sign in to this website.</span>
              </span>
            </label>
          </div>

          {save.isError && (
            <p role="alert" className="text-sm text-destructive">
              {apiErrorText(save.error, 'Could not save. Please try again.')}
            </p>
          )}

          <div className="flex justify-end gap-2 border-t border-border pt-4">
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready} loading={save.isPending}>
              {user ? 'Save' : 'Add user'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
