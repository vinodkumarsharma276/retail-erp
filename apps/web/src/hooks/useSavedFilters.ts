import { useCallback, useState } from 'react';
import { useAuthStore } from '../stores/auth-store';
import { useShopStore } from '../stores/shop-store';

/** Filter values as the page's address carries them. Empty ones are not kept. */
export type SavedFilters = Record<string, string>;

/**
 * One key per screen, shop and person: each shop sells different things, and people share the
 * shop's computer. "All Shops" counts as a shop of its own. Kept through signing out, so it is
 * there when they come back.
 */
const storageKey = (screen: string, shopName: string, userId: string) =>
  `saved-filters:${screen}:${shopName}:${userId}`;

function read(key: string | null): SavedFilters {
  if (!key) return {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== ''));
  } catch {
    // Storage blocked, or something else under this name: open the screen without a choice.
    return {};
  }
}

/**
 * Remembers the filters someone chose on a screen, in this browser, for their next visit to it in
 * the same shop. `saved` follows the shop chosen in the header.
 *
 * `screen` names the storage key, so give every screen its own. Save only what the person picked
 * by hand, and let an address that carries filters win: a link to one invoice's products must not
 * be narrowed by last week's category. A saved id may be gone by the next visit, so check it
 * against what is on offer before using it.
 */
export function useSavedFilters(screen: string) {
  const userId = useAuthStore((s) => s.user?.id);
  const shopName = useShopStore((s) => s.currentShopName);
  const key = userId && shopName ? storageKey(screen, shopName, userId) : null;
  const [held, setHeld] = useState(() => ({ key, filters: read(key) }));
  let saved = held.filters;
  if (held.key !== key) {
    saved = read(key);
    setHeld({ key, filters: saved });
  }

  const save = useCallback(
    (filters: SavedFilters) => {
      const kept = Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== ''));
      setHeld({ key, filters: kept });
      if (!key) return;
      try {
        if (Object.keys(kept).length === 0) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(kept));
      } catch {
        // Storage full or blocked: the choice still holds until the page is left.
      }
    },
    [key],
  );

  return { saved, save };
}
