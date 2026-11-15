-- Suppliers belong to a shop. Each shop is its own GST entity with its own
-- books, so a supplier both VE and VHA buy from is two records, one per shop.
ALTER TABLE "distributors" ADD COLUMN "shop_id" TEXT;

-- Backfill. A supplier used by one shop goes to it. One used by several is
-- split: the busiest shop keeps the record, every other shop gets a copy and
-- its own bills, advances, bank rows and stock are moved onto that copy. One
-- used nowhere goes to its creator's primary shop, else the tenant's first.
DO $$
DECLARE
  d RECORD;
  used_shops TEXT[];
  home TEXT;
  other TEXT;
  copy_id TEXT;
BEGIN
  FOR d IN SELECT id, tenant_id, created_by FROM "distributors" LOOP
    SELECT array_agg(shop_id ORDER BY n DESC, shop_id) INTO used_shops FROM (
      SELECT shop_id, sum(n) AS n FROM (
        SELECT shop_id, count(*) AS n FROM "purchases" WHERE distributor_id = d.id GROUP BY shop_id
        UNION ALL SELECT shop_id, count(*) FROM "supplier_advances" WHERE distributor_id = d.id GROUP BY shop_id
        UNION ALL SELECT shop_id, count(*) FROM "statement_transactions" WHERE distributor_id = d.id GROUP BY shop_id
        UNION ALL SELECT shop_id, count(*) FROM "products" WHERE distributor_id = d.id AND purchase_id IS NULL GROUP BY shop_id
      ) u GROUP BY shop_id
    ) s;

    IF used_shops IS NULL THEN
      home := NULL;
      SELECT us.shop_id INTO home FROM "user_shops" us
       WHERE us.user_id = d.created_by AND us.tenant_id = d.tenant_id
       ORDER BY us.is_primary DESC, us.created_at LIMIT 1;
      IF home IS NULL THEN
        SELECT id INTO home FROM "shops" WHERE tenant_id = d.tenant_id ORDER BY created_at, id LIMIT 1;
      END IF;
      UPDATE "distributors" SET shop_id = home WHERE id = d.id;
      CONTINUE;
    END IF;

    UPDATE "distributors" SET shop_id = used_shops[1] WHERE id = d.id;

    FOR i IN 2 .. coalesce(array_length(used_shops, 1), 1) LOOP
      other := used_shops[i];
      copy_id := gen_random_uuid()::text;
      INSERT INTO "distributors" (id, tenant_id, shop_id, company_name, contact_person, phone, alt_phone, email,
        gst_number, pan_number, address_line1, address_line2, city, state, pincode, bank_name, bank_account_number,
        bank_ifsc, bank_branch, payment_terms, credit_limit, dynamic_attributes, is_active, created_by, created_at, updated_at)
      SELECT copy_id, tenant_id, other, company_name, contact_person, phone, alt_phone, email,
        gst_number, pan_number, address_line1, address_line2, city, state, pincode, bank_name, bank_account_number,
        bank_ifsc, bank_branch, payment_terms, credit_limit, dynamic_attributes, is_active, created_by, created_at, updated_at
      FROM "distributors" WHERE id = d.id;
      INSERT INTO "distributor_categories" (id, tenant_id, distributor_id, category_id)
      SELECT gen_random_uuid()::text, tenant_id, copy_id, category_id FROM "distributor_categories" WHERE distributor_id = d.id;

      UPDATE "purchases" SET distributor_id = copy_id WHERE distributor_id = d.id AND shop_id = other;
      UPDATE "supplier_advances" SET distributor_id = copy_id WHERE distributor_id = d.id AND shop_id = other;
      UPDATE "statement_transactions" SET distributor_id = copy_id WHERE distributor_id = d.id AND shop_id = other;
      UPDATE "products" SET distributor_id = copy_id WHERE distributor_id = d.id AND purchase_id IS NULL AND shop_id = other;
    END LOOP;

    -- Stock follows the bill it came on, wherever the unit is now.
    UPDATE "products" p SET distributor_id = pu.distributor_id
      FROM "purchases" pu
     WHERE p.purchase_id = pu.id AND p.distributor_id = d.id AND pu.distributor_id <> d.id;
  END LOOP;
END $$;

ALTER TABLE "distributors" ALTER COLUMN "shop_id" SET NOT NULL;

-- CreateIndex
CREATE INDEX "distributors_shop_id_idx" ON "distributors"("shop_id");

-- AddForeignKey
ALTER TABLE "distributors" ADD CONSTRAINT "distributors_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
