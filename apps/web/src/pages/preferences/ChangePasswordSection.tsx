import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useChangePasswordMutation } from '../../hooks/useAuth';
import { useAuthStore } from '../../stores/auth-store';
import { useToastStore } from '../../stores/toast-store';
import { queryClient } from '../../lib/query-client';

const FIELD_CLS =
  'w-full rounded-md border border-input bg-field px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring';
const MIN_LENGTH = 8;

/**
 * Change your own password. The API ends every other session, so on success
 * this one signs out too and the user signs in with the new password.
 */
export function ChangePasswordSection() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const change = useChangePasswordMutation();
  const logout = useAuthStore((s) => s.logout);
  const addToast = useToastStore((s) => s.addToast);
  const navigate = useNavigate();

  const problem =
    next.length > 0 && next.length < MIN_LENGTH
      ? `Use at least ${MIN_LENGTH} characters.`
      : confirm.length > 0 && confirm !== next
        ? 'The new passwords do not match.'
        : next.length > 0 && next === current
          ? 'Choose a password different from the current one.'
          : null;
  const ready = current.length > 0 && next.length >= MIN_LENGTH && confirm === next && next !== current;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setError(null);
    change.mutate(
      { currentPassword: current, newPassword: next },
      {
        onSuccess: () => {
          addToast({ type: 'success', message: 'Password changed. Sign in with your new password.' });
          queryClient.clear();
          logout();
          navigate('/login');
        },
        onError: (err: any) => {
          setError(err?.response?.data?.error ?? 'Could not change the password. Try again.');
        },
      },
    );
  };

  return (
    <section id="password" className="mb-6 rounded-lg border bg-card p-5">
      <h2 className="text-base font-semibold mb-1">Change password</h2>
      <p className="text-xs text-muted-foreground mb-4">
        You will be signed out on every device and sign in again with the new password.
      </p>
      <form onSubmit={submit} className="grid gap-4 sm:grid-cols-3">
        <label className="block text-sm font-medium">
          Current password
          <input
            type="password"
            autoComplete="current-password"
            className={`${FIELD_CLS} mt-1`}
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </label>
        <label className="block text-sm font-medium">
          New password
          <input
            type="password"
            autoComplete="new-password"
            className={`${FIELD_CLS} mt-1`}
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </label>
        <label className="block text-sm font-medium">
          Repeat new password
          <input
            type="password"
            autoComplete="new-password"
            className={`${FIELD_CLS} mt-1`}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </label>
        <div className="sm:col-span-3 flex items-center justify-between gap-3">
          <p className="text-xs text-destructive min-h-4" role="alert">
            {error ?? problem ?? ''}
          </p>
          <button
            type="submit"
            disabled={!ready || change.isPending}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
          >
            <KeyRound className="h-4 w-4" />
            {change.isPending ? 'Changing…' : 'Change password'}
          </button>
        </div>
      </form>
    </section>
  );
}
