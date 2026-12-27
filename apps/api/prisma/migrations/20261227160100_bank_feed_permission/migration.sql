-- Managing bank feeds followed the old role names "owner" and "admin". It now
-- has its own permission, given here to every Owner and Admin role so nobody
-- working in one of those roles loses it.
INSERT INTO "permissions" ("id", "key", "module", "description")
VALUES (gen_random_uuid()::text, 'bank.manage_feeds', 'bank', 'Connect and manage automatic bank feeds')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id")
SELECT gen_random_uuid()::text, r."tenant_id", r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" = 'bank.manage_feeds'
WHERE r."code" IN ('owner', 'admin')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
