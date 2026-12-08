-- Dental outreach: legal form for the cold-email gate, a detail line on tasks
-- (call tasks carry the TPS/CTPS reminder), and a uniqueness record on each
-- outreach message. Additive only: every column is nullable or defaulted, so
-- code deployed before this migration keeps working against it.

-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "companyNumber" TEXT,
ADD COLUMN     "contactName" TEXT,
ADD COLUMN     "legalEntityName" TEXT,
ADD COLUMN     "legalForm" TEXT NOT NULL DEFAULT 'unknown',
ADD COLUMN     "legalFormCheckedAt" TIMESTAMP(3),
ADD COLUMN     "legalFormEvidence" TEXT,
ADD COLUMN     "legalFormSource" TEXT;

-- AlterTable
ALTER TABLE "OutreachMessage" ADD COLUMN     "uniquenessJson" TEXT;

-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "detail" TEXT;
