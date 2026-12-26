-- Active-family checks on every bearer request must skip prior rotations.
-- The leading column still supports family-wide lookups.
BEGIN;
CREATE INDEX "Session_familyId_revokedAt_expiresAt_idx" ON "Session"("familyId", "revokedAt", "expiresAt");
DROP INDEX "Session_familyId_idx";
COMMIT;
