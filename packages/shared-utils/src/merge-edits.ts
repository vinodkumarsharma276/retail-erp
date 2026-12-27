/**
 * Puts one person's unsaved edits on top of a newer version of the record.
 * A field they changed keeps their value; every other field takes the latest.
 */
export function mergeEdits<T extends object>(base: T, mine: T, latest: T) {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const merged = { ...mine };
  /** Changed only by the other person: now in `merged`. */
  const theirs: Array<keyof T> = [];
  /** Changed by both, differently: `merged` keeps mine. */
  const both: Array<keyof T> = [];
  for (const key of Object.keys(latest) as Array<keyof T>) {
    const iChanged = !same(mine[key], base[key]);
    if (!iChanged) merged[key] = latest[key];
    if (same(latest[key], base[key]) || same(latest[key], mine[key])) continue;
    (iChanged ? both : theirs).push(key);
  }
  return { merged, theirs, both };
}