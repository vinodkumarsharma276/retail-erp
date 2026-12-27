# Employees

## Purpose and scope

Maintain shop employee profiles linked to existing user accounts and explain the separate
employee collection-access contract. Web left rail **Employees** opens `/employees`, with
`/employees/new` and `/employees/:id/edit`. There is no separate employee detail screen.
This is not payroll processing, attendance, GPS tracking or an implemented route-planning product.
[Installment](installment.md) owns collection schedules/payments; [Customers](customers.md)
owns contact identities.

## Implementation status

| Surface | Status | Evidence / limits |
|---|---|---|
| API | Implemented profiles | [Routes](../../apps/api/src/modules/employees/employees.routes.ts), [service](../../apps/api/src/modules/employees/employees.service.ts): list, account picker, detail, create, update, deactivate/reactivate. Collections use installment APIs. |
| Web | Implemented profiles | [List](../../apps/web/src/pages/employees/EmployeeListPage.tsx) with status filter and deactivate/reactivate, [form](../../apps/web/src/pages/employees/EmployeeFormPage.tsx). No assignment, history or location screen. |
| Flutter | Planned | New app for all authorized roles with staged authorized web parity. Existing Expo employee collections are legacy implementation, not Flutter. |

Profiles were reviewed, tested and checked in a browser on **2026-12-27**. The collection and Expo
notes are from the 2026-11-10 source review and were not run.

## Business rules and invariants

- `Employee` links one existing tenant `User` (`userId` unique) to a shop and optional designation,
  joining date, salary, Aadhaar, address and emergency contact. Creating a profile neither creates
  a login nor assigns a role/permission.
- Creation verifies user existence and rejects a second profile for the same user (409).
  It does not check the user's role is `employee`, or validate that user's shop membership against
  the profile shop. The term employee profile and JWT employee role are not interchangeable.
- The list shows active profiles unless asked for deactivated or all, newest first. Joined user
  `isActive` is a different field: deactivating a profile does not switch off the login, and the
  web dialog says so.
- Update can set nullable fields and `isActive`; it cannot relink user or move shop.
  There is no DELETE, payroll payout or employee self-service API in this module.
- A profile is created only in one selected shop. All Shops is refused (400) rather than guessing,
  because a profile cannot be moved afterwards.
- **Salary and Aadhaar** are read and written only with `employees.view_private`. A save that
  contains either field without it is refused (403), even to clear it, so someone who was never
  shown the value cannot wipe it.
- **Nothing in the code creates collection assignments**; installments only filter by them and a
  sale deletion removes them. A user on the legacy `employee` role therefore gets empty dated
  collection lists unless rows were added by hand.
- `EmployeeCollectionAssignment.employeeId` is a **User ID**, used by installment queries,
  not the personnel `Employee.id`. Collection filters match active assignments.
- Collection payments store the acting user as collector. Merely creating a personnel profile
  does not assign that user schedules or grant installment permissions.

## Access, tenancy, and shop scope

- Employee profiles are available on every plan. The `mobile_app` switch no longer hides them
  (2026-12-27); a tenant without the mobile app gains the screen for roles that already hold
  `employees.*`, and no tenant loses it.
- Route guards: `employees.list` for list/detail, `employees.create` for create,
  `employees.edit` to change details, `employees.deactivate` to change `isActive` (edit alone is
  not enough, and deactivate alone cannot edit), `employees.view_private` for salary and Aadhaar.
  The account picker needs `employees.create` plus `users.list`, so it reveals no accounts to
  someone who could not already list them.
- `employees.view_private` is held by Owner and Admin by default. Custom roles that could open the
  employee list no longer see salary or Aadhaar until it is granted to them.
- Actual usable permissions follow [shared access](../../packages/shared-types/src/access.ts):
  grants minus denies/disabled features/missing prerequisites. Do not infer access from default
  admin/accountant/employee labels.
- The list covers the shops in view: the header's shop, or in All Shops every active shop the user
  is assigned to. Detail and update refuse (404) a profile whose shop is not in view, through the
  shared [`requireInView`](../../apps/api/src/middleware/shop-view.ts).
- [Tenant Prisma](../../apps/api/src/config/database.ts) filters/stamps tenant data.
  [Shop middleware](../../apps/api/src/middleware/shop-scope.ts) validates active tenant shop membership
  and permission-based switching.
- [Field filter](../../apps/api/src/middleware/field-access.ts) removes `salary` and
  `aadhaarNumber` from every employee response without `employees.view_private`. The customer
  Aadhaar permission is separate and does not apply here.
- Collection date/today/range endpoints require `installments.tab.todays_scheduled` and feature
  `installments`. For JWT role exactly `employee`, controllers override requested `employeeId`
  with the current **user ID**, limiting those lists to active assignments in scoped shops.
  This legacy role-specific data filter exists even though route authorization is permission-based.
- Other installment capabilities use their own permissions: `installments.list`, `.detail`,
  `.record_payment`, `.payment_timeline`, `.tab.all_overdue`, `.tab.search`, etc.
  **Do not generalize assignment filtering:** call-list/overdue/search/detail/payment handlers
  are not all filtered by employee assignment, and ID-based payment does not compare the
  target schedule shop to `shopFilter`. See [Installment](installment.md).
- Collectors without sales access can retain installment permissions; the rulebook removes
  installment access from sanitized sales viewers, not indiscriminately from everyone lacking
  `sales.view_real`.

## User workflows

1. Provision the login/permissions and shop access through user administration separately.
2. Select one shop, create an employee profile linked to that user, enter optional employment/contact
   fields, then save. Missing user is 404; duplicate link is 409.
3. Search profiles by name, username, designation or phone; edit or clear details.
4. Deactivate someone from their row (with a confirmation). Set Status to Deactivated to find and
   reactivate them. Switch off the login separately in Settings.
5. Collector signs in to the legacy collection app, opens assigned dated collections and records
   permitted payments. Assignment data must already exist; there is no assignment endpoint in
   this router.
6. Investigate missing collection work by checking tenant/shop, effective installment permissions,
   active assignments and **user-ID** linkage rather than profile ID.

## API contracts and data

Prefix `/api/v1/employees`; success/error envelopes, paginated list, 201 on create.

| Method and suffix | Contract |
|---|---|
| `GET /` | `page`, `pageSize`, optional `search` and `status` (`active` default, `inactive`, `all`); profiles of the shops in view, each with its shop. Searches designation, full name, username and phone (three or more digits; spaces, dashes and country code are ignored). |
| `GET /available-users` | Every active login without a profile, active or not: `{ id, username, fullName, role }`, by name, not paginated. Needs `employees.create` and `users.list`. |
| `POST /` | Required UUID `userId`; optional nullable employment/contact fields. 400 in All Shops. |
| `GET /:id` | Profile with selected user/shop data; 404 when its shop is not in view. |
| `PUT /:id` | Partial update; an absent key keeps the value, `null` clears it. 404 when its shop is not in view. |

[Validation](../../apps/api/src/modules/employees/employees.validation.ts): designation ≤100,
joining date `YYYY-MM-DD` regex, salary nonnegative, Aadhaar exactly 12 digits when provided,
emergency contact ≤15; salary at most 99,999,999.99 (the column's limit); date regex alone does
not establish a real calendar date. Salary is returned as a Decimal string.
No assignment, location, collection-history, attendance or payroll endpoints are present here.

## Web behavior

[Routes](../../apps/web/src/App.tsx) guard list/create/edit separately.
[Hooks](../../apps/web/src/hooks/useEmployees.ts) provide paginated list/detail and mutation
invalidation. List debounces search from two characters, filters by status, and shows edit and
deactivate/reactivate only to people who hold those permissions.
The form's account dropdown uses `GET /employees/available-users`, so it is never cut to one page
and leaves out accounts that already have a profile. Without `users.list`, or when loading fails,
it says so instead of showing an empty list.
A blank field is sent as `null` and cleared; salary `0` and paise are saved. Salary and Aadhaar are
shown and sent only when the user holds `employees.view_private` **and** the loaded record contains
them, so a stale permission can never turn into a wiped value.
Adding an employee in All Shops asks for one shop first. A profile outside the selected shop shows
a message, not an empty form. The table has the shared Refresh button, and the header shop stays in
step across browser tabs.

## Mobile behavior and differences

Existing [Expo login](../../apps/mobile/app/(auth)/login.tsx) presents an “Employee Collection App”
with shop selection; [collections hooks](../../apps/mobile/src/hooks/useCollections.ts) query
today/date collections, schedule details and payment API.
Legacy [payment form](../../apps/mobile/src/components/PaymentForm.tsx) offers cash, UPI,
credit/debit card and opt-in server preview penalty/deduction, not every API payment mode.
Its partial tab currently omits the displayed promise date and posts a plain payment; no promise
is saved by that path.

NEW Flutter is planned for all authorized tenant roles, not just employee collectors, with eventual
authorized web parity and staged releases. Proposed employee capability includes permitted profile
lookup/management alongside collection work, with user/profile/assignment distinctions preserved.
No Flutter implementation now. Offline collection writes, retry/idempotency, notifications,
location capture and background sync remain open; catalog permissions are not delivered features.

## Dependencies and cross-feature effects

- User accounts/roles and shop membership must exist independently of personnel profiles.
- [Installment](installment.md) owns `EmployeeCollectionAssignment`, payment attribution, promises
  and corrections. [Customers](customers.md) supplies contact data.
- [Shared permissions](../../packages/shared-types/src/permissions.ts) contain assignment,
  history and location keys, but those names alone establish no endpoint or workflow. Only these
  three still depend on the `mobile_app` plan switch.
- [Permission catalog sync](../../apps/api/prisma/seed/sync-permission-catalog.ts) must run once on
  each existing database, or nobody (owners included) sees salary and Aadhaar.
- All-role Flutter planning must not perpetuate role-name authorization assumptions or falsely
  promise every collection endpoint enforces assignment ownership.

## Code and source references

- API [routes](../../apps/api/src/modules/employees/employees.routes.ts),
  [controller](../../apps/api/src/modules/employees/employees.controller.ts),
  [service](../../apps/api/src/modules/employees/employees.service.ts),
  [validation](../../apps/api/src/modules/employees/employees.validation.ts),
  [shop check](../../apps/api/src/middleware/shop-view.ts), [registration](../../apps/api/src/app.ts), [schema](../../apps/api/prisma/schema.prisma).
- Collection [routes](../../apps/api/src/modules/installments/installments.routes.ts),
  [controller](../../apps/api/src/modules/installments/installments.controller.ts),
  [service](../../apps/api/src/modules/installments/installments.service.ts).
- Web list/form/hooks and Expo source linked above;
  [profile tests](../../apps/api/tests/integration/employees.test.ts),
  [access tests](../../apps/api/tests/unit/access-rules.test.ts).

## Verification and acceptance

2026-12-27: [employees.test.ts](../../apps/api/tests/integration/employees.test.ts) (EP1–EP11) covers
the plan switch, shop view and by-ID checks, private fields on read and write, phone search,
deactivate/reactivate and its permission, the account picker beyond 20 accounts, All Shops create
and the salary limit; each failed before its fix. Access rule P12 covers the plan switch. The list
and form were checked in a browser with made-up data as an Admin and as a manager without
`employees.view_private`. Collection behavior and the Expo app were not run.
Acceptance cases:
- Missing user, duplicate profile, inactive-only list exclusion, nullable updates and salary zero.
- Feature off, missing edit/create grants, user deny, cross-tenant IDs and cross-shop target IDs.
- All Shops lists every assigned shop and no other.
- Profile deactivation does not accidentally appear to disable login; role changes do not
  incorrectly imply profile reassignment.
- Employee-role dated collections ignore caller-supplied other employee ID, match active
  user-ID assignments and stay within permitted shops.
- Independently verify detail/payment/call-list assignment and target-shop enforcement rather
  than extrapolating from date-list behavior.
- Legacy partial-payment promise omission and `/users` lookup failure are visible recovery cases.

## Known gaps and next work

- No screen or API assigns collection work to collectors. This is a new feature that needs the
  owner's choice: every collector sees the whole shop (how tenant `vn`'s custom Collector role works
  today, since the assignment filter applies only to the legacy `employee` role), or work is
  assigned per person.
- Collection assignment filtering is endpoint-specific, not a complete authorization boundary.
- Creating a profile does not check that the account can access the profile's shop.
- The table's export covers the page on screen, not every page.
- No attendance, payroll or location tracking; Flutter has no Employees screen.

## Decisions and review checkpoint

2026-12-27 (the owner asked for every reported gap to be fixed; these choices were made without
asking and can be changed):
- Salary and Aadhaar share one permission, `employees.view_private`, for Owner and Admin.
- Deactivating needs the existing `employees.deactivate` permission; before, edit was enough.
- Employees is ungated instead of getting its own plan switch: a new switch would be off for every
  existing tenant until someone turned it on.
- Creating in All Shops is refused, as purchase import already does.

2026-11-10: Existing Expo is legacy; new Flutter is an all-authorized-role target with staged
eventual parity. API over comments/screens when they disagree.
Coordinator owns `docs/features/checkpoints.json`; do not infer fresh hashes from this prose.
