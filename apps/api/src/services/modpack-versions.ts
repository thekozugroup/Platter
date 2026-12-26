import {
  modpackVersionIdSchema,
  parseModrinthReference,
  type ModpackDetail,
  type CheckModpackFilesRequest,
  type CompareModpackRequest,
  type PinModpackRequest,
  type ServerPermission,
} from '@platter/shared';
import type { Prisma } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { describePackBoot } from './modpack-boot.js';
import { writeTransaction } from '../db.js';
import { getDriver } from '../orchestration/registry.js';
import { badRequest, conflict, forbidden, invalidState, unauthenticated } from '../lib/errors.js';
import { inspectModpack, resolveModpackPin, type PackSelection } from '../mods/modpack-catalog.js';
import { checkRequiredMods } from '../mods/pack-files.js';
import { compareIndexedFiles } from '../mods/pack-comparison.js';
import { assertScope, liveActor, type AuthContext, type ServerRecord } from '../plugins/auth.js';
import { parseServerVariables } from '../lib/server-variables.js';
import { invalidatePackSummaries, packSummary } from './pack-summaries.js';
import {
  serverPermissionsFor,
  stageModrinthPack,
  type ModrinthPackPin,
  type PackActor,
} from './servers.js';

function selection(variables: Record<string, string>): PackSelection {
  const reference = parseModrinthReference(variables['MODRINTH_MODPACK'] ?? '');
  if (!reference)
    throw badRequest('Choose a Modrinth pack or enter a Modrinth project ID or link.');
  const version = variables['MODRINTH_VERSION']?.trim();
  if (reference.version && version && reference.version !== version) {
    throw badRequest('The Modrinth link and pack version specify different releases.');
  }
  const game = variables['VERSION']?.trim();
  const loader = variables['MODRINTH_LOADER']?.trim().toLowerCase();
  return {
    projectRef: reference.ref,
    currentVersion: version || reference.version || null,
    ...(game && !['SNAPSHOT', 'LATEST'].includes(game) && { gameVersion: game }),
    ...(loader && { loader }),
  };
}

/** Existing create clients may send a public link or an unambiguous release number. */
export async function resolveNewPack(
  variables: Record<string, string>,
  signal: AbortSignal,
): Promise<ModrinthPackPin> {
  if (variables['EULA'] !== 'true')
    throw badRequest('Accept the Minecraft EULA before creating this server.');
  const { currentVersion, ...pack } = selection(variables);
  return resolveModpackPin(
    {
      ...pack,
      versionId: currentVersion ?? null,
      legacy: !modpackVersionIdSchema.safeParse(currentVersion).success,
    },
    signal,
  );
}

export function configuredPack(
  server: Pick<ServerRecord, 'id' | 'variables' | 'blueprintKey'>,
  log: FastifyBaseLogger,
) {
  const variables = parseServerVariables(server.variables, server.id, log);
  if (
    server.blueprintKey !== 'minecraft-java' ||
    variables['TYPE']?.trim().toUpperCase() !== 'MODRINTH'
  ) {
    throw badRequest('This server does not use a Modrinth modpack.');
  }
  return { variables, pack: selection(variables), expected: variables['MODRINTH_VERSION'] || null };
}

/** Public releases are associated with a private server here. Authorize
 * each caller separately, including those sharing a cached fleet lookup. */
function reader(server: ServerRecord, auth: AuthContext | null, log: FastifyBaseLogger) {
  return async (tx: Prisma.TransactionClient) => {
    if (!auth) throw unauthenticated();
    const active = await liveActor(tx, auth);
    assertScope(active, 'server.view');
    const held = await serverPermissionsFor(server, active.user, log, tx);
    if (!held?.has('server.view')) throw forbidden('You can no longer view this server.');
  };
}

async function assertPackUnchanged(
  server: ServerRecord,
  signal: AbortSignal,
  check: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<void> {
  signal.throwIfAborted();
  // The pin and the caller's access must be valid in the same snapshot.
  // No registry, Docker or file operations while holding the database lock.
  await writeTransaction(async (tx) => {
    const matches = await tx.server.findFirst({
      where: {
        id: server.id,
        ownerId: server.ownerId,
        blueprintKey: server.blueprintKey,
        variables: server.variables,
      },
      select: { id: true },
    });
    if (!matches) throw conflict('The server settings changed. Check for pack updates again.');
    await check(tx);
  });
  signal.throwIfAborted();
}

export async function checkPackUpdate(
  server: ServerRecord,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
  signal: AbortSignal,
) {
  const { pack } = configuredPack(server, log);
  const summary = await packSummary(server.id, pack, signal);
  await assertPackUnchanged(server, signal, reader(server, auth, log));
  return summary;
}

export async function checkPackVersions(
  server: ServerRecord,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
  signal: AbortSignal,
  requestedVersion?: string,
  includeReleaseNotes = false,
): Promise<ModpackDetail> {
  const { pack } = configuredPack(server, log);
  // The worker checks the exact release against the stored target before
  // trimming to 200 choices. A successful lookup puts it first for review.
  const detail = await inspectModpack(
    { ...pack, ...(requestedVersion && { requestedVersion }) },
    signal,
    includeReleaseNotes,
  );
  await assertPackUnchanged(server, signal, reader(server, auth, log));
  return detail;
}

function assertReadableState(server: ServerRecord) {
  if (
    server.suspended ||
    !['running', 'offline', 'crashed', 'install_failed'].includes(server.status)
  )
    throw invalidState('Check server files when the server is running or stopped.');
}

// A slow archive download can outlive a change in owner, access, pack,
// lifecycle or storage. Check before reading disk and again before disclosure.
type AccessCheck = (db?: Prisma.TransactionClient) => Promise<ReadonlySet<ServerPermission>>;

function diskReviewGuard(server: ServerRecord, checkAccess: AccessCheck) {
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    // Mount inspection can block on Docker. Finish it before sampling the
    // server, user and grant together, outside any slow network operation.
    const driver = await getDriver(server.nodeId);
    await driver.assertDataMount(server.id);
    signal.throwIfAborted();
    const held = await writeTransaction(async (tx) => {
      const matches = await tx.server.findFirst({
        where: {
          id: server.id,
          nodeId: server.nodeId,
          ownerId: server.ownerId,
          containerId: server.containerId,
          blueprintKey: server.blueprintKey,
          variables: server.variables,
          status: server.status,
          modpackBoot: server.modpackBoot,
          memoryMb: server.memoryMb,
          suspended: false,
        },
        select: { id: true },
      });
      if (!matches) throw conflict('The server or pack changed. Check for updates again.');
      return checkAccess(tx);
    });
    signal.throwIfAborted();
    return held;
  };
}

export async function comparePackVersions(
  server: ServerRecord,
  input: CompareModpackRequest,
  log: FastifyBaseLogger,
  signal: AbortSignal,
  checkAccess: AccessCheck,
) {
  if (server.suspended) throw invalidState('This server is suspended.');
  const { pack, expected } = configuredPack(server, log);
  if (input.expectedVersion !== expected || pack.currentVersion !== expected)
    throw conflict('The configured pack changed. Check for updates again.');
  if (input.versionId === expected) throw conflict('Select a different release to compare.');
  if (input.checkLocalConfig) {
    assertReadableState(server);
    if (pack.gameVersion !== input.gameVersion || pack.loader !== input.loader)
      throw conflict('The configured pack changed. Check for updates again.');
  }
  const guard = diskReviewGuard(server, checkAccess);
  const report = await compareIndexedFiles(server.id, pack, input, signal, async (signal) => {
    await guard(signal);
  });
  await assertPackUnchanged(server, signal, checkAccess);
  return report;
}

export async function checkPackFiles(
  server: ServerRecord,
  input: CheckModpackFilesRequest,
  log: FastifyBaseLogger,
  signal: AbortSignal,
  checkReadAccess: AccessCheck,
) {
  assertReadableState(server);
  const { variables, pack, expected } = configuredPack(server, log);
  if (
    expected !== input.expectedVersion ||
    pack.currentVersion !== expected ||
    pack.gameVersion !== input.gameVersion ||
    pack.loader !== input.loader
  )
    throw conflict('The configured pack changed. Check for updates again.');

  return checkRequiredMods(
    server.id,
    pack,
    input,
    signal,
    diskReviewGuard(server, checkReadAccess),
    (loaderVersion, readLogs) =>
      describePackBoot(
        server.modpackBoot,
        variables,
        server.memoryMb,
        loaderVersion,
        readLogs && server.status === 'running' && server.containerId
          ? async () => {
              const driver = await getDriver(server.nodeId);
              const state = await driver.inspect(server.id);
              return state.id === server.containerId ? state : null;
            }
          : undefined,
      ),
  );
}

export async function changePackVersion(
  server: ServerRecord,
  input: PinModpackRequest,
  log: FastifyBaseLogger,
  signal: AbortSignal,
  actor: PackActor,
) {
  const { pack, expected } = configuredPack(server, log);
  if (
    server.suspended ||
    !['offline', 'provisioning', 'install_failed', 'crashed'].includes(server.status)
  ) {
    throw invalidState('Stop the server before changing its modpack.');
  }
  if (input.expectedVersion !== expected)
    throw conflict('The configured modpack changed. Check for updates again.');
  if (input.versionId === expected) throw conflict('This version is already configured.');
  if (
    (pack.gameVersion && input.gameVersion && pack.gameVersion !== input.gameVersion) ||
    (pack.loader && input.loader && pack.loader !== input.loader)
  ) {
    throw badRequest('A pack update must keep the current Minecraft version and loader.');
  }
  // A caller can confirm what they reviewed. Only saved settings or the
  // current release can establish compatibility, even if a pin has vanished.
  const pin = await resolveModpackPin(
    { ...pack, versionId: input.versionId, legacy: false },
    signal,
  );
  if (
    (input.gameVersion && pin.gameVersion !== input.gameVersion) ||
    (input.loader && pin.loader !== input.loader)
  ) {
    throw conflict('The release changed. Check for updates again.');
  }
  if (pin.projectId !== input.projectId)
    throw conflict('The configured project changed. Check for updates again.');
  const updated = await stageModrinthPack(server, pin, log, actor, signal);
  invalidatePackSummaries(pack.projectRef, pin.projectId);
  return { pin, updated };
}
