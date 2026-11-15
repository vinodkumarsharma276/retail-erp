/**
 * Slows password guessing: after MAX_FAILURES wrong passwords for one
 * username from one client IP within WINDOW_MS, further attempts for that
 * pair are refused until the window has passed. A successful login clears
 * the counter. In memory, so it covers the single API instance we run and
 * resets on restart.
 */
export const MAX_FAILURES = 10;
export const WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED = 50_000;

const failures = new Map<string, number[]>();

function keyFor(tenantId: string, username: string, ip: string) {
  return `${tenantId}\u0000${username.trim().toLowerCase()}\u0000${ip}`;
}

function recent(key: string, now: number) {
  const list = (failures.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
  if (list.length > 0) failures.set(key, list);
  else failures.delete(key);
  return list;
}

/** Milliseconds until another attempt is allowed, or 0 when allowed now. */
export function loginBlockedFor(tenantId: string, username: string, ip: string, now = Date.now()): number {
  const list = recent(keyFor(tenantId, username, ip), now);
  if (list.length < MAX_FAILURES) return 0;
  return list[list.length - MAX_FAILURES] + WINDOW_MS - now;
}

export function recordLoginFailure(tenantId: string, username: string, ip: string, now = Date.now()) {
  const key = keyFor(tenantId, username, ip);
  const list = recent(key, now);
  list.push(now);
  failures.set(key, list);
  if (failures.size > MAX_TRACKED) {
    // Drop the oldest entries instead of growing without bound.
    for (const k of failures.keys()) {
      failures.delete(k);
      if (failures.size <= MAX_TRACKED / 2) break;
    }
  }
}

export function clearLoginFailures(tenantId: string, username: string, ip: string) {
  failures.delete(keyFor(tenantId, username, ip));
}
