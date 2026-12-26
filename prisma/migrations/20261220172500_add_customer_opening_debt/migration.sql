-- AlterTable
ALTER TABLE "fish_erp"."customer"
ADD COLUMN "opening_debt" DECIMAL(18,2) NOT NULL DEFAULT 0,
ADD COLUMN "opening_debt_note" VARCHAR(500);
