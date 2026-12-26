-- Provisioning and earlier uptime do not prove a particular release reached readiness.
ALTER TABLE "Server" ADD COLUMN "modpackBoot" TEXT;
