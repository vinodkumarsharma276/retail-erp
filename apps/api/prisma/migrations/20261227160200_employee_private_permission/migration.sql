-- Salary and Aadhaar now need their own permission, given here to every Owner
-- and Admin role, so they keep seeing them without running the catalog script.
INSERT INTO "permissions" ("id", "key", "module", "description")
VALUES (gen_random_uuid()::text, 'employees.view_private', 'employees', 'See and edit employee salary and Aadhaar')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id")
SELECT gen_random_uuid()::text, r."tenant_id", r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" = 'employees.view_private'
WHERE r."code" IN ('owner', 'admin')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
