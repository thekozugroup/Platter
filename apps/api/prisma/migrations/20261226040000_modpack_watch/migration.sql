-- No existing server is enrolled. Install the empty table and indexes atomically.
BEGIN;
CREATE TABLE "ModpackWatch" (
    "serverId" TEXT NOT NULL PRIMARY KEY,
    "revision" TEXT NOT NULL,
    "ownerId" TEXT,
    "actorId" TEXT,
    "projectId" TEXT,
    "versionId" TEXT,
    "gameVersion" TEXT,
    "loader" TEXT,
    "nextCheckAt" DATETIME,
    "checkedAt" DATETIME,
    "status" TEXT,
    "summary" TEXT,
    CONSTRAINT "ModpackWatch_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ModpackWatch_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ModpackWatch_nextCheckAt_serverId_idx" ON "ModpackWatch"("nextCheckAt", "serverId");

CREATE INDEX "ModpackWatch_projectId_nextCheckAt_serverId_idx" ON "ModpackWatch"("projectId", "nextCheckAt", "serverId");

CREATE INDEX "ModpackWatch_actorId_idx" ON "ModpackWatch"("actorId");
COMMIT;
