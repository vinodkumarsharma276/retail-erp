-- CreateTable
CREATE TABLE "purchase_import_drafts" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "source_format" VARCHAR(40) NOT NULL,
    "billed" BOOLEAN NOT NULL DEFAULT true,
    "period" VARCHAR(100),
    "sheet_owner_name" VARCHAR(300),
    "stage" VARCHAR(20) NOT NULL DEFAULT 'identify',
    "status" VARCHAR(20) NOT NULL DEFAULT 'open',
    "source_rows" JSONB NOT NULL,
    "rows" JSONB NOT NULL,
    "skipped_rows" JSONB NOT NULL DEFAULT '[]',
    "decisions" JSONB NOT NULL DEFAULT '{}',
    "invoices" JSONB NOT NULL DEFAULT '[]',
    "discarded_keys" JSONB NOT NULL DEFAULT '[]',
    "imported" JSONB NOT NULL DEFAULT '{}',
    "batch_id" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_import_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "purchase_import_drafts_tenant_id_shop_id_status_idx" ON "purchase_import_drafts"("tenant_id", "shop_id", "status");

-- AddForeignKey
ALTER TABLE "purchase_import_drafts" ADD CONSTRAINT "purchase_import_drafts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_import_drafts" ADD CONSTRAINT "purchase_import_drafts_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_import_drafts" ADD CONSTRAINT "purchase_import_drafts_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_import_drafts" ADD CONSTRAINT "purchase_import_drafts_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "purchase_import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

