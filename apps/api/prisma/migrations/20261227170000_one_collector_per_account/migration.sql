-- An installment account has at most one collector. Keep the newest active
-- assignment of any account that has several, then enforce it.
DELETE FROM "employee_collection_assignments" a
USING (
  SELECT "id", row_number() OVER (PARTITION BY "schedule_id" ORDER BY "is_active" DESC, "created_at" DESC, "id") AS n
  FROM "employee_collection_assignments"
) ranked
WHERE ranked."id" = a."id" AND ranked.n > 1;

-- DropIndex
DROP INDEX "employee_collection_assignments_schedule_id_idx";

-- CreateIndex
CREATE UNIQUE INDEX "employee_collection_assignments_schedule_id_key" ON "employee_collection_assignments"("schedule_id");
