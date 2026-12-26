-- Existing archives cannot establish which pack was configured at the time.
-- Leave both columns NULL. Never infer a historical pin from today's server.
BEGIN;
ALTER TABLE "Backup" ADD COLUMN "modrinthProjectId" TEXT;
ALTER TABLE "Backup" ADD COLUMN "modrinthVersionId" TEXT;
COMMIT;
