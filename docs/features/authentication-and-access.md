# Authentication and access

## Purpose and scope

A supporting capability, deliberately not a tenant left-rail destination. It binds a
tenant user session to one business, resolves usable permissions, selects accessible
shops and restricts sensitive response fields. Tenant login is `/login`; personal
preferences are `/preferences`. Administrative grant editing lives in
[Settings](settings.md); the separate platform identity is documented under
[platform administration](platform-administration.md).

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented | Tenant resolver, access/refresh tokens, shop membership and shared permission rules; lifecycle caveats below. |
| Web | Implemented | Login, session rehydration, automatic refresh, permission guards and navigation-time permission refresh. |
| Flutter | Foundation implemented | Explicit tenant login, secure credentials, rotating refresh (shared safely with a background isolate), authoritative identity/access loading, offline start with the last confirmed identity, shop selection and logout. Customer Searching is the first business screen; Expo is separate legacy. |

Source-reviewed **2026-11-10**; roles and tenant accounts reviewed **2026-11-15**; token,
deactivation and role-lifecycle fixes verified on 2026-11-15 by API tests and against the real
local `vn` accounts. Not runtime-certified on web/Flutter screens. API behavior takes precedence
over client controls, comments, legacy role descriptions and planned mobile behavior.

## Business rules and invariants

- Tenant resolution precedes tenant authentication: explicit nonempty `X-Tenant-Slug`
  wins, then a supported host subdomain. Bare localhost/127.0.0.1/0.0.0.0 uses
  `BOOTSTRAP_TENANT_SLUG` (default `vn`); `star.localhost` selects `star`.
  Production apexes come from `TENANT_APEX_DOMAINS` (default `retailerpai.com` since 2026-11-14;
  the web mirrors it with `VITE_TENANT_APEX_DOMAINS`). The hosted web and app call
  `api.retailerpai.com` with `X-Tenant-Slug`, so the API host itself names no tenant.
  Bare production apexes and unsupported/multilabel production subdomains do not silently
  choose a tenant. Missing/unknown tenants return 404; suspended/cancelled tenants return 403.
- Credentials are checked against `(tenantId, username)` and an active user using bcrypt.
  Login chooses the first active assigned shop ordered primary-first, then creation order.
  No active assignment means 403; login does not accept a client-selected shop contract.
- Access JWTs carry user/username/legacy role, tenant, shop and mobile-only claims.
  Tenant authentication accepts only such a token: one carrying a `scope` claim (platform
  admin) gets 403; one missing the user, tenant or shop claim gets 401; a tenant claim that
  differs from the resolved tenant gets 403. Platform authentication symmetrically requires
  `scope: 'platform'` and a platform user ID. Both kinds share one signing secret, so these
  claim checks are what keeps them apart.
- Every authenticated tenant request re-reads the user (one lookup): a switched-off user gets 401
  at once, whatever the access token's expiry, and the role label and mobile-only flag come from
  the row, not the token.
- **Sessions** (2026-12-27): each sign-in has a `session_id`, kept on its refresh tokens across
  rotations and named in its access tokens as `sid`. A token whose session has no live refresh
  token gets 401, so anything that revokes refresh tokens (sign-out, password change or reset,
  switching off, scripts) also ends the access tokens already issued. Rotation swaps the tokens in
  one transaction, so requests under way are not cut off. Tokens issued before this have no `sid`
  and run out within an hour. Platform sessions work the same way.
- Refresh credentials are opaque UUIDs, SHA-256 hashed in storage, valid for seven days,
  tenant-bound, and rotated by revoking the old credential and storing a replacement together.
  A switched-off user's refresh credentials never refresh. Logout ends the session named by the
  access token, and the submitted refresh token if any. Password change/reset and every in-app deactivation (`DELETE /users/:id`,
  `PUT /users/:id` with `isActive: false`, `--deactivate-unlisted`) revoke refresh credentials;
  reactivating does not revive them, so the person signs in again.
- Usable access is `(role grants ∪ user grants) − user denies`, then disabled-feature
  permissions and missing prerequisites are removed repeatedly until stable. Role grants come
  from `roleId` only and only while that role is active (`Role.isActive`); the legacy
  `users.role` label grants nothing. System roles cannot be switched off.
  Owner is a seeded permission template, not an unconditional route-check bypass.
- Owner accounts and Owner-level permissions are protected on top of the permission checks: only an
  Owner manages Owners, nobody else hands out an Owner-level permission they do not hold, and one
  active Owner always remains ([settings rules](settings.md#business-rules-and-invariants),
  [owner-protection.ts](../../apps/api/src/modules/roles/owner-protection.ts), 2026-12-27).
- Sanitized-sale viewers (`sales.view_sanitized` without `sales.view_real`) lose installment
  and related sensitive routes/permissions through the shared rulebook. Field employees
  without sales access are not automatically treated as sanitized-sale viewers.
- **Collectors:** installment access (`installments.list` or `.detail`) without
  `installments.view_all_accounts` shows only the accounts assigned to that person, in every list, by
  ID and wherever else installment data appears (`seesOnlyAssignedAccounts` in
  [access.ts](../../packages/shared-types/src/access.ts), 2026-12-27). The permission decides, not the
  role name; give it to any new role that should see the whole shop
  ([Installment](installment.md#access-tenancy-and-shop-scope)).

## Access, tenancy, and shop scope

Prisma's extension automatically constrains operations on models with `tenantId` and
stamps creates within AsyncLocalStorage tenant context. Outside that context, including
platform operations, it does not do so. Raw SQL is not covered; nested relation inputs
are not a universal tenant-membership validator. Jobs/scripts must explicitly supply
tenant constraints or establish context.

`shopScope` is opt-in per route, not a global property of authenticated routes:

- Without usable `shop.switch`, a header cannot override the JWT shop.
- A specific `X-Shop-Id` override with `shop.switch` must have a current-tenant active
  `UserShop` assignment.
- `X-Shop-Id: all` additionally needs `shops.view_all` or `shop.view_all`; the filter contains
  only active assigned shop IDs. No assignments yields 403. “All shops” never means
  every shop or every tenant.
- Aggregate mode retains the JWT shop as a legacy `shopId` alongside `shopIds/allShops`.
  Services must honor the latter; do not assume every legacy service aggregates correctly.
- `shop.switch` depends on `multi_shop`; all-shop keys depend on `all_shops_view`.

The route's `requirePermission` / `requireAnyPermission` checks usable grants.
The [field filter](../../apps/api/src/middleware/field-access.ts) removes protected keys
recursively by API prefix: product purchase cost/margin/distributor; customer Aadhaar,
phone/guarantor chain; customer-search mobile/raw values; distributor bank/GST/credit;
sale purchase-price/profit; installment interest; transfer prices; shop bank details.
UI column hiding alone is not protection.

### Roles and tenant accounts

Default role templates ([permissions.ts](../../packages/shared-types/src/permissions.ts)) seed each
tenant's `Role` rows; tenants can then edit them in [Settings](settings.md):

| Role code | Default grants (summary) |
|---|---|
| `owner` | Every permission key. |
| `admin` | Everything except role/permission management (keeps `roles.list`), impersonation, `sales.view_sanitized`, sale edit/delete/history/approve, `users.edit_permissions`, `distributors.clear_payments`. |
| `accountant` | Finance and operations lists/detail/create/edit across products, distributors, purchases, customers, Customer Searching (no import), real sales, installments, expenses, bank and reports; `shop.switch`; no dashboard or role management. |
| `others` | Sanitized sales only, basic products/customers, Customer Searching list/detail/create. |
| `employee` | Mobile-only (`isMobileOnly`) installment collection on accounts assigned to them, plus customer detail/phone. |

Tenant `vn` (Vinod Electronics) has real staff accounts, provisioned 2026-11-14 in the **local**
database only and all active. To avoid committing personal data, names, phone numbers and
passwords are kept outside the repository:

| Role | People | Shops |
|---|---|---|
| Owner | 4 | all 4 (VE, NHE, NE, VHA) |
| Owner | 1 | NHE only |
| Admin | 2 | all 4 |
| Admin | 1 | NHE, NE, VHA |
| Admin | 1 | NE, VHA |
| Admin | 1 | NHE only |
| Accountant | 3 | all 4 |
| Collector (custom; the owner's "Employees") | 6 | all 4 |

- **Collector** is a `vn` custom role, not a shared default: the employee role's collection grants
  plus Customer Searching (list/detail/create), customers (list/create) and `shop.switch`; legacy
  role `others`, not mobile-only, no sales permissions. For `vn`, accountants also lost
  `distributors.clear_payments`, giving Owner ⊇ Admin ⊇ Accountant ⊇ Collector
  ([settings decision](settings.md#decisions-and-review-checkpoint)), and on 2026-11-15 gained the
  all-shops view (`shops.view_all` plus its prerequisite `shops.list`, which only opens
  `GET /shops` — already reachable through `shop.switch`).
- **Real access checked 2026-11-15** (local API, every account): owners 188 usable permissions,
  admins 177, accountants 101 (sales, installments, customers, Customer Searching, products,
  distributors, purchases, expenses, bank, all-shops view; no dashboard, transfers, users,
  roles or Customer Searching import), collectors 19 (installments, customers, Customer
  Searching; no sales). People with fewer than four shops get 403 for an unassigned shop.
- **Source of truth for the roster:** `%USERPROFILE%\.retailerp\accounts\vn-accounts.json`, applied
  with [apply-tenant-accounts.ts](../../apps/api/prisma/seed/apply-tenant-accounts.ts) (dry run
  unless `--apply`; refuses config or password files inside the repo). Approved username
  spellings are in that file; change people/roles/shops there and re-apply, not by ad hoc SQL.
- **Passwords:** each person was given a generated `xxxx-xxxx-xxxx` password (2026-11-14), written
  only to `%USERPROFILE%\.retailerp\accounts\vn-passwords-<timestamp>.csv`. On 2026-11-15, at the
  owner's request, **every local account (all 19 included) was set to `1234`** with
  `set-dev-password.ts --all`, so that CSV no longer matches the local database. Anyone can change
  theirs after signing in (web user menu/Preferences → *Change password*, or the app's Account tab).
- **Placeholder users:** the 42 seeded `vn` test logins (`vinod_owner`, `ve_emp1`, …) were
  **permanently deleted** from the local database on 2026-11-15 at the owner's request (backup
  taken first, outside the repo). Their sessions and shop assignments went with them; rows they
  created (≈51k register entries, ≈44k customers, products, purchases, audit logs) keep their
  data with `createdBy`/`userId` set to null by the foreign keys (no sale, payment, promise or
  transfer referenced them). `vn` now has only the 19 real accounts.
- **Hosted copy:** there is no hosted database yet. During the data-copy step of
  [deployment and release](deployment-and-release.md) the 19 accounts go into the hosted copy with
  **new generated passwords** (`--reset-passwords`; the local `1234` must never reach it), and
  `--deactivate-unlisted` switches off every other user there and ends their sessions.

## User workflows

1. Open the intended tenant host, submit username/password and receive tokens, user,
   tenant, feature snapshot, usable permissions and the automatically selected shop.
   Correct the tenant host/header rather than retrying another tenant's credentials.
2. Reload the web app with a stored token: `/auth/me` hydrates user, permissions,
   preferences and feature state. A failed initial hydration clears the access token.
3. Select an assigned shop or authorized all-shop view. A single-shop switch can mint a
   new access token through `/auth/switch-shop`; request headers also support selection on
   shop-scoped APIs. Unauthorized or inactive memberships must not yield data.
4. After an administrator edits access, the current page refetches `/auth/me` on navigation;
   API guards remain authoritative even before the UI catches up.
5. Change password with the current password, or log out. On refresh failure the web
   client clears credentials and returns to login instead of retrying indefinitely.

## API contracts and data

Prefix `/api/v1/auth`; normal responses use `{ success: true, data }`, errors
`{ success: false, error }`. Public means no bearer token, not no tenant resolution.

| Method / path | Contract / guard |
|---|---|
| GET `/shops` | Public tenant-active shop dropdown, `{ id, name, code }`; not user-specific assignments. |
| POST `/login` | Public; Zod nonempty username/password. Returns access/refresh tokens, user, tenant, features, permissions, selected shop. 10 wrong passwords for one username from one IP within 15 minutes → 429 with `Retry-After` until the window passes. |
| POST `/refresh` | Public; nonempty `refreshToken`; validates tenant, stored expiry/revocation and that the user is active (401 otherwise), rotates credentials, selects active assigned shop. |
| GET `/me` | Authentication; current DB user, assigned shops, tenant, feature snapshot, usable permissions and preferences. |
| GET `/preferences` | Authentication; current user's preferences JSON or `{}`. |
| PUT `/preferences` | Authentication; shallow-merges the submitted object into existing preferences; no strict preference-key/value schema here. |
| POST `/logout` | Authentication; optional `refreshToken`. Ends this session at once. |
| PUT `/change-password` | Authentication; current password nonempty, new password 8–200 characters and different from the current one. Wrong current password returns 400. Ends every session, this one included. |
| POST `/switch-shop` | Authentication and UUID `shopId`; controller additionally checks usable `shop.switch` and an assignment to that active shop; returns replacement access token and shop. |

Role grants and user overrides use `Role`, `Permission`, `RolePermission`, `UserPermission`;
membership uses `UserShop`. The role enum remains for legacy behavior but `roleId` drives
DB grants. The override editor's returned `effective` field is only the raw grant-minus-deny
set; `/auth/me` applies feature/prerequisite filtering and is the client authority for
what can actually be used.

Role/user permission caches expire after **60 seconds**. Role permission replacement,
switching a role on/off, or role deletion clears that role and all user-cache entries; role
assignment and override saves clear the affected user. Invalidation is process-local, so
script/other-instance changes can wait for TTL (accepted while the API runs as one instance;
revisit before running several). Deactivation does not depend on these caches: the active
flag is read on every request. Feature and tenant-resolution caches separately use 60-second
TTLs and platform mutation invalidation. Do not promise instantaneous fleet-wide permission
changes.

## Web behavior

The tenant API client derives tenant from host/environment, attaches bearer, tenant and
selected-shop headers, trims JSON/query strings and queues concurrent 401 requests behind
one refresh attempt. Tenant tokens are held in browser localStorage and in-memory stores.
`ProtectedRoute` runs `/auth/me` while a token exists, invalidates it on navigation, and
syncs permissions/features/preferences. `PermissionGuard` checks usable grants; the rail
uses separate `nav.*` grants. A hidden rail item is not proof the API is forbidden.

Settings permission saves explicitly invalidate current-session `['auth', 'me']`.
Other signed-in sessions see changes when they refetch and cache TTLs permit; there is no
push-based permission broadcast. `/preferences` is available to every authenticated
tenant user without a Settings grant.

## Mobile behavior and differences

Flutter is the approved **new** client, eventually covering web workflows for **all
authorized tenant roles**, preserving the same tenant headers, membership checks,
feature/prerequisite filtering and field restrictions. Staging does not change server policy.
The [Flutter foundation](../../apps/mobile-flutter/README.md) implements explicit tenant login
and LAN/HTTPS API configuration, encrypted API/tenant/token/shop persistence, startup `/auth/me`,
single-flight refresh rotation, one bounded 401 retry, shop switching and server logout with
local cleanup. Passwords are not stored or trimmed. Server changes clear the saved credentials;
stale requests cannot repopulate a cleared session. Storage/network/server errors are visible.

The Modules/Account shell uses effective grants and feature flags, including `mobile_app`. For
now (owner decision 2026-11-10) it additionally lists only Customer Searching and Installments
to every role except `owner`, using `user.role` from `/auth/me` — a display choice, not an
access rule; the API still checks permissions on every request.
Foreground/manual revalidation blocks protected UI when the server answers with a failure.
When the server **cannot be reached**, the app continues with the last server-confirmed identity
(saved in secure storage, removed on sign-out) and shows an offline banner — an owner decision
for offline Customer Searching reads (2026-11-10), with no time limit; server checks still
decide every request, and a disconnected device only learns of revoked access when it next
reaches the server. Offline writes remain absent.

Current Expo is legacy: its login store only permits `employee` plus `isMobileOnly`.
It submits a chosen `shopId` even though the current API login validator/controller chooses
the assigned shop itself, and its restore flow expects an older `/auth/me` shape.
These are compatibility caveats, not proof of Flutter restrictions or working mobile parity.
No Expo deletion or application change is part of this documentation.

## Dependencies and cross-feature effects

[Settings](settings.md) edits grants/assignments;
[platform administration](platform-administration.md) sets tenant status and feature flags.
[Notifications](notifications.md) must reuse these boundaries when delivery is implemented.
The shared rulebook governs all modules, including sanitized sales/installments and
customer-search prerequisites. New permission keys need catalog, prerequisite/feature
mapping, default-role policy and existing-tenant catalog synchronization together.

## Code and source references

- [Auth routes](../../apps/api/src/modules/auth/auth.routes.ts),
  [controller](../../apps/api/src/modules/auth/auth.controller.ts),
  [service](../../apps/api/src/modules/auth/auth.service.ts),
  [validators](../../apps/api/src/modules/auth/auth.validation.ts).
- [Tenant resolver](../../apps/api/src/middleware/tenant-resolver.ts),
  [JWT authentication](../../apps/api/src/middleware/auth.ts),
  [platform authentication](../../apps/api/src/middleware/platform-auth.ts),
  [shop scope](../../apps/api/src/middleware/shop-scope.ts),
  [permissions/cache](../../apps/api/src/middleware/permissions.ts),
  [feature snapshot/gate](../../apps/api/src/middleware/feature-gate.ts),
  [database extension](../../apps/api/src/config/database.ts).
- User and role lifecycle: [users service](../../apps/api/src/modules/users/users.service.ts),
  [users validation](../../apps/api/src/modules/users/users.validation.ts),
  [roles service](../../apps/api/src/modules/roles/roles.service.ts).
- [Access rulebook](../../packages/shared-types/src/access.ts),
  [permission catalog/templates](../../packages/shared-types/src/permissions.ts),
  [feature catalog](../../packages/shared-types/src/features.ts),
  [catalog synchronization](../../apps/api/prisma/seed/sync-permission-catalog.ts),
  [schema](../../apps/api/prisma/schema.prisma).
- Web [API client](../../apps/web/src/lib/api-client.ts),
  [session guard](../../apps/web/src/routes/ProtectedRoute.tsx),
  [permission guard](../../apps/web/src/routes/PermissionGuard.tsx),
  [auth queries](../../apps/web/src/hooks/useAuth.ts).
- Account provisioning [apply-tenant-accounts.ts](../../apps/api/prisma/seed/apply-tenant-accounts.ts)
  (core [tenant-accounts.ts](../../apps/api/prisma/seed/tenant-accounts.ts)), dev-only
  [set-dev-password.ts](../../apps/api/scripts/set-dev-password.ts) (sets only seed-default
  passwords to `1234`; `--all` forces), login throttle
  [login-throttle.ts](../../apps/api/src/modules/auth/login-throttle.ts), tests
  [accounts-and-login.test.ts](../../apps/api/tests/integration/accounts-and-login.test.ts).
- Change password: web [ChangePasswordSection.tsx](../../apps/web/src/pages/preferences/ChangePasswordSection.tsx),
  Flutter [change_password_page.dart](../../apps/mobile-flutter/lib/features/auth/change_password_page.dart).
- Legacy Expo [auth hook](../../apps/mobile/src/hooks/useAuth.ts),
  [auth store](../../apps/mobile/src/stores/auth-store.ts).
- Flutter [client](../../apps/mobile-flutter/lib/core/api_client.dart),
  [session controller](../../apps/mobile-flutter/lib/core/session_controller.dart),
  [secure store](../../apps/mobile-flutter/lib/core/session_store.dart),
  [login page](../../apps/mobile-flutter/lib/features/auth/login_page.dart) and
  [session tests](../../apps/mobile-flutter/test/session_test.dart).

## Verification and acceptance

Backend descriptions are source-reviewed. Flutter analysis, synthetic HTTP/session/storage
adapter/widget tests and an Android debug build passed. These are not a live ERP login
certification; API/PostgreSQL were not running. iOS build/Keychain requires a Mac.
The Android app was installed/launched and its real login form was verified on-device; the
smoke build's example server address must be replaced with a reachable LAN API for live login.
Existing [access-rule unit tests](../../apps/api/tests/unit/access-rules.test.ts) and
[tenant-isolation integration tests](../../apps/api/tests/integration/tenant-isolation.test.ts)
are starting points, not a certification of every lifecycle path.

2026-11-15 evidence: full API suite `npm test` — 27 files, 377 tests passed (including A8–A11
for token kinds, deactivation, role lifecycle and reset length); `npx turbo typecheck` clean.
Against the running local API and Docker database, every real `vn` account was checked with
tokens for its own user and shop (results under
[roles and tenant accounts](#roles-and-tenant-accounts)); a platform-scoped token now gets 403
on tenant routes and a token without a tenant claim 401; seeded placeholder logins
(`vinod_owner`, `ve_emp1`, `star_owner`) still logged in, refreshed and loaded `/auth/me` (the
`vn` ones were deleted later that day; after the deletion all 19 real accounts were re-checked
with their own passwords and `star_owner` still logs in; later still, every account was set to
`1234` and all 19 `vn` logins were confirmed with it). Web and
Flutter screens were not re-driven by hand.

Later acceptance should check: header-over-host tenant selection; unknown/suspended tenants;
same username in two tenants; tenant-token mismatch; missing/expired bearer; refresh rotation
and reuse; no active shop; unauthorized/inactive shop override; assigned-only all-shop results;
role plus grant plus deny combinations; prerequisite removal; disabled features; sanitized
sale users unable to reach installment data; sensitive fields absent from JSON, not only UI;
navigation updating grants; multi-process cache expiry; logout/password-change behavior until
access JWT
expiry; preferences partial merge without overwriting unrelated keys.

## Known gaps and next work

Resolved 2026-11-15 (see decisions): token-kind isolation, deactivated users keeping access
until token expiry or refreshing indefinitely, `PUT /users` changing only the legacy role label,
`POST /users` creating users without a role record, inactive roles still granting, unvalidated
role edits, the four-character reset minimum.

Still open, in suggested order:

1. Login lockout and the permission caches are in memory, per process; fine for one API
   instance, revisit before running several.
2. No MFA, account recovery or session-management (list/end my sessions) UI.
3. People moved to a custom role before 2026-12-27 keep their old `users.role` label until their
   role is next changed. Settings, shops, bank feeds and the platform reset no longer read it.

The legacy `users.role` label still travels in the JWT and `/auth/me`; the Flutter shell uses it
only to choose which modules to list (display, not access). Do not use it for authorization.

## Decisions and review checkpoint

2026-12-27 (collectors, the owner's decision): new permission `installments.view_all_accounts`. Migration
`20261227170100_view_all_accounts_permission` gives it to every role that could open installments
except `employee` and `collector`, so nobody else loses access. It needs no prerequisite on purpose:
dropping it would hide the shop's accounts from someone who has only the list or only the detail.
`installments.assign_to_employee` now needs it.

2026-12-27 (sessions): signing out, or changing or resetting a password, now ends access at once
instead of leaving issued tokens usable for up to an hour. Before this the web's sign-out was also
refused (400, no refresh token sent), so it never ended the session. An inactive shop is no longer
offered by `/auth/me` or given a token. Migration `20261227160000_track_sign_in_sessions` adds a
nullable column to both refresh-token tables; nobody is signed out by it. Covered by A12–A14 in
[accounts-and-login.test.ts](../../apps/api/tests/integration/accounts-and-login.test.ts) and OP15–OP16
in [owner-protection.test.ts](../../apps/api/tests/integration/owner-protection.test.ts).
Users, shops and old role names: [settings](settings.md#decisions-and-review-checkpoint).

2026-12-27: Owner accounts protected from Admins on every user and role route; details and choices in
[settings](settings.md#decisions-and-review-checkpoint).

2026-11-15 (access review with the real `vn` accounts, owner-approved fixes):

- **Token kinds:** before this, a platform-admin token sent to tenant `/auth/me` returned the
  tenant's first user (an owner, every permission) because the missing user ID matched any
  row; other routes answered 500, and tokens without a tenant claim were accepted. Tenant
  authentication now refuses scoped tokens (403) and tokens missing user/tenant/shop (401);
  platform authentication also requires a platform user ID.
- **Deactivation:** authentication re-reads `isActive` per request; refresh refuses inactive
  users; `PUT /users/:id` with `isActive: false` revokes refresh tokens like `DELETE` does.
- **Roles:** `PUT /users/:id` rejects `role` (400; change roles with
  `PUT /roles/users/:userId/role`); `POST /users` links the tenant role with that code and needs
  an 8+ character password; a switched-off role grants nothing and switching it clears the
  permission cache; system roles cannot be switched off; `PUT /roles/:id` changes only name,
  description and the on/off switch (it previously passed the body straight to the database).
- **Passwords:** administrative reset needs 8+ characters (API and Settings dialog), matching
  self-service change.
- **`vn` accountants** get the all-shops view (roster `grant`, applied locally with
  apply-tenant-accounts.ts; dry run first; no passwords or other users changed).
- **Local rate limit:** the API-wide per-IP limit is off unless `RATE_LIMIT_MAX` is set or
  `NODE_ENV=production` (default 100, hosted template 300); per-route caps on OCR and statement
  upload stay on ([config](../../apps/api/src/config/index.ts)).
- Cross-instance cache invalidation: accepted as TTL-based while there is one API instance.

Covered by A8–A11 in [accounts-and-login.test.ts](../../apps/api/tests/integration/accounts-and-login.test.ts)
and `parseRateLimitMax` in [deployment-config.test.ts](../../apps/api/tests/unit/deployment-config.test.ts).

2026-11-14 (accounts for the hosted tenant): `POST /auth/switch-shop` now checks the `shop.switch`
permission instead of the owner/admin/accountant role names (resolves the earlier gap; collectors
with several shops can switch). Login is locked for a username from one client IP for up to 15
minutes after 10 wrong passwords (429 + `Retry-After`; in memory, single instance;
[login-throttle.ts](../../apps/api/src/modules/auth/login-throttle.ts)). `PUT /auth/change-password`
accepts any current password and requires a new one of 8+ characters that differs from it; it
revokes every refresh token. Users change their password in web Preferences → *Change password*
(signs out) and in the Flutter Account tab. Covered by
[accounts-and-login.test.ts](../../apps/api/tests/integration/accounts-and-login.test.ts).

2026-11-14 ([deployment and release](deployment-and-release.md)): with `NODE_ENV=production` the
API refuses to start unless `JWT_SECRET`/`JWT_REFRESH_SECRET` are distinct random strings of 32+
characters (no `dev-secret` fallback), `DATABASE_URL` is set and `CORS_ORIGIN` lists exact https
origins. Behind the hosted proxy `TRUST_PROXY=1` makes the per-IP rate limit (`RATE_LIMIT_MAX`,
300 in the production template; off locally since 2026-11-15) see the real client IP. Tenant apex default is
`retailerpai.com`. Unit-tested in
[deployment-config.test.ts](../../apps/api/tests/unit/deployment-config.test.ts).

2026-11-10: supporting capability, no additional tenant rail item. API and shared access
rulebook are authoritative. Flutter is approved for all authorized roles, not restricted
by employee-only legacy Expo policy. This is source review, not runtime certification.
The shared Flutter implementation is now the foundation for all feature chats; reuse it.
Machine-readable source inventory/hashes are maintained through the feature checkpoint workflow.
