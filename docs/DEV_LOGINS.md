# Dev logins (local database only)

> **Local development only.** These accounts exist only in the seeded local
> database. Never use these passwords on a live server. Before going live,
> every real user must get their own strong password.

- **Password for every account below:** `1234`
- Local database since 2026-11-15: Vinod Electronics has **only its 19 real staff accounts**
  (not listed here; usernames are in the roster outside the repository; since 2026-11-15 they also
  use `1234` locally, and get fresh passwords before any hosted copy; see
  [authentication and access](features/authentication-and-access.md#roles-and-tenant-accounts)).
  Its 42 seeded test logins were deleted. For testing with `1234`, use **Star Electronics**.

## Two tenants — log in at the tenant's own address

Each business (tenant) has its own address, and its usernames only work
there. A Vinod Electronics login is refused at the Star Electronics address
and the other way round.

| Tenant | Local address | Live address (when hosted) | Plan | Shops | Users |
|---|---|---|---|---|---|
| **Vinod Electronics** | http://localhost:5180 (or http://vn.localhost:5180) | vn.retailerpai.com | Enterprise — every module | 4 | 19 real staff (no test logins) |
| **Star Electronics** | http://star.localhost:5180 | star.retailerpai.com | Standard — no Bank Statements, OCR, mobile app, push notifications, sale approvals or year-on-year reports | 2 | 9 |

If the database is re-seeded, passwords go back to the seed default
`RetailERP@2026`. To set every account still on a seed default password to `1234` again
(accounts with their own password, such as the real staff, are left alone; `--all` forces every
account):

```bash
cd apps/api
npx tsx scripts/set-dev-password.ts
```

Star Electronics is created by its own script (it refuses to run twice):

```bash
cd apps/api
npx tsx prisma/seed/star-electronics.seed.ts
```

**What each role can do** is set in Settings → Roles & Users and can be
changed per role or per user. The descriptions below are the defaults.

---

# Tenant 1 — Vinod Electronics

Address: http://localhost:5180

Shop codes: **VE** Vinod Electronics · **VHA** Vinod Home Appliances ·
**NE** Naveen Electronics · **NHE** New Harshita Electronics

**No test logins.** On 2026-11-15 the 42 seeded test accounts (`vinod_owner`, `ve_admin1`,
`ve_emp1`, …) were permanently deleted from the local database at the owner's request. The
tenant now has only the 19 real staff accounts (password `1234` locally since 2026-11-15; usernames kept
outside the repository; see
[authentication and access](features/authentication-and-access.md#roles-and-tenant-accounts)).
Records those test accounts created (imported register entries, customers, products,
purchases) remain, with an empty "created by".

A fresh local database seeded with `npm run db:seed` gets the test accounts again
(password `RetailERP@2026`; `set-dev-password.ts` sets them to `1234`). Do not re-seed the
current database just to get them back: use the Star Electronics logins below for testing.

---

# Tenant 2 — Star Electronics (demo tenant)

Address: **http://star.localhost:5180** — these logins don't work at
http://localhost:5180.

Sample data: 2 suppliers, 2 purchases (10 units), 8 customers, 5 sales
(2 cash, 1 Bajaj Finance, 2 self-finance with some EMIs collected) and
3 expenses — enough to check that neither tenant sees the other's records.

Shop codes: **SE** Star Electronics · **SM** Star Mobiles (both in Lucknow)

## Owner (full access, both shops — within the Standard plan)

| Username | Name | Password |
|---|---|---|
| `star_owner` | Ravi Agarwal | `1234` |

## Admins (home shop first, can switch to both)

| Username | Name | Shops | Password |
|---|---|---|---|
| `se_admin1` | Star Electronics Admin | SE, SM | `1234` |
| `sm_admin1` | Star Mobiles Admin | SM, SE | `1234` |

## Accountants (can switch to both shops)

| Username | Name | Shops | Password |
|---|---|---|---|
| `se_acc1` | Star Electronics Accountant | SE, SM | `1234` |
| `sm_acc1` | Star Mobiles Accountant | SM, SE | `1234` |

## Staff — "Others" role (own shop only; self-finance sales show as cash sales)

| Username | Name | Shop | Password |
|---|---|---|---|
| `se_staff1` | Star Electronics Staff | SE | `1234` |
| `sm_staff1` | Star Mobiles Staff | SM | `1234` |

## Employees (installment collectors — mobile app only)

The web app turns these accounts away with "Please use the mobile app".
Star's plan doesn't include the mobile app, which hides employee management
for Star's managers — but these collector logins still work against the API
for installment collection.

| Username | Name | Shop | Password |
|---|---|---|---|
| `se_emp1` | Star Electronics Collector | SE | `1234` |
| `sm_emp1` | Star Mobiles Collector | SM | `1234` |

---

## Platform admin (SaaS operator console) — not created yet

This is where tenants are onboarded and their features switched on or off.

The local database has **no** platform admin account yet. The console is a
separate login at http://admin.localhost:5180. To create the account:

```bash
cd apps/api
npx tsx prisma/seed/bootstrap-platform-admin.ts
```

| Username | Email | Password |
|---|---|---|
| `platform_admin` | admin@retailerp.com | `PlatformAdmin@2026` (or `1234` after running `set-dev-password.ts` again) |
