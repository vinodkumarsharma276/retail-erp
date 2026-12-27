-- Collectors now see only the installment accounts assigned to them. Seeing the
-- whole shop is its own permission, given here to every role that could already
-- open installments except the two collector roles, so nobody else loses access.
INSERT INTO "permissions" ("id", "key", "module", "description")
VALUES (gen_random_uuid()::text, 'installments.view_all_accounts', 'installments', 'See every account of the shop (without this: only accounts assigned to them)')
ON CONFLICT ("key") DO NOTHING;

UPDATE "permissions" SET "description" = 'Assign accounts to collectors' WHERE "key" = 'installments.assign_to_employee';

INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id")
SELECT gen_random_uuid()::text, r."tenant_id", r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" = 'installments.view_all_accounts'
WHERE r."code" NOT IN ('employee', 'collector')
  AND EXISTS (
    SELECT 1 FROM "role_permissions" rp
    JOIN "permissions" held ON held."id" = rp."permission_id"
    WHERE rp."role_id" = r."id" AND held."key" IN ('installments.list', 'installments.detail')
  )
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

-- People who open installments through a personal grant, not their role.
INSERT INTO "user_permissions" ("id", "tenant_id", "user_id", "permission_id", "effect", "updated_at")
SELECT gen_random_uuid()::text, u."tenant_id", u."id", p."id", 'grant', CURRENT_TIMESTAMP
FROM "users" u
LEFT JOIN "roles" r ON r."id" = u."role_id"
JOIN "permissions" p ON p."key" = 'installments.view_all_accounts'
WHERE COALESCE(r."code", u."role"::text) NOT IN ('employee', 'collector')
  AND EXISTS (
    SELECT 1 FROM "user_permissions" up
    JOIN "permissions" held ON held."id" = up."permission_id"
    WHERE up."user_id" = u."id" AND up."effect" = 'grant' AND held."key" IN ('installments.list', 'installments.detail')
  )
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp."role_id" = r."id" AND r."is_active" AND rp."permission_id" = p."id"
  )
ON CONFLICT ("user_id", "permission_id") DO NOTHING;
