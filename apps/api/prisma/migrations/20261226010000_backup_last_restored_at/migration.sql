-- Existing archives and interrupted restore claims do not prove a successful restore.
ALTER TABLE "Backup" ADD COLUMN "lastRestoredAt" DATETIME;
