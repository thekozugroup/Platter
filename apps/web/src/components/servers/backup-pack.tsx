import { Link } from 'react-router';
import {
  backupModpackSchema,
  idSchema,
  modpackVersionIdSchema,
  modpackVersionSchema,
  type Backup,
  type Server,
} from '@platter/shared';

const reviewSchema = backupModpackSchema.extend({
  serverId: idSchema,
  backupId: idSchema,
  expectedVersion: modpackVersionIdSchema,
});

export function backupPin(backup: Backup | null) {
  if (!backup?.configuredModpack || backup.status !== 'completed') return null;
  const pin = backupModpackSchema.safeParse(backup.configuredModpack);
  return pin.success && pin.data.version.toUpperCase() !== 'SNAPSHOT' ? pin.data : null;
}

/** Check both ends of the link. History can outlive a
 * permission or configuration change. Only the API can confirm compatibility. */
export function backupReview(server: Server, state: unknown) {
  if (!state) return null;
  const result = reviewSchema.safeParse(state);
  if (!result.success) return null;
  const { serverId, project, version, expectedVersion } = result.data;
  const vars = server.variables;
  if (
    server.id !== serverId ||
    server.status === 'deleting' ||
    server.status === 'suspended' ||
    server.blueprintKey !== 'minecraft-java' ||
    vars.TYPE !== 'MODRINTH' ||
    vars.MODRINTH_MODPACK !== project ||
    vars.MODRINTH_VERSION !== expectedVersion ||
    expectedVersion === version ||
    expectedVersion.toUpperCase() === 'SNAPSHOT' ||
    version.toUpperCase() === 'SNAPSHOT' ||
    !modpackVersionSchema.shape.loaders.element.safeParse(vars.MODRINTH_LOADER).success ||
    !/^\d+\.\d+(?:\.\d+)?(?:-(?:pre|rc)\d+)?$/.test(vars.VERSION ?? '') ||
    !server.permissions.includes('backups.read') ||
    !server.permissions.includes('backups.restore') ||
    !server.permissions.includes('server.view') ||
    !server.permissions.includes('server.update') ||
    !server.permissions.includes('files.write')
  )
    return null;
  return result.data;
}

export function BackupPack({
  server,
  backup,
  busy,
}: {
  server: Server;
  backup: Backup;
  busy: boolean;
}) {
  const pin = backupPin(backup);
  if (!pin || backup.serverId !== server.id || !server.permissions.includes('backups.read'))
    return null;
  const review =
    !busy &&
    backupReview(server, {
      ...pin,
      serverId: backup.serverId,
      backupId: backup.id,
      expectedVersion: server.variables.MODRINTH_VERSION,
    });
  return (
    <div className="flex flex-wrap items-center gap-x-4 text-caption text-label-secondary wrap-anywhere">
      <p>
        Configured at backup · Modrinth <span className="font-mono">{pin.project}</span> · Version{' '}
        <span className="font-mono">{pin.version}</span>
      </p>
      {review ? (
        <Link
          to={`/servers/${server.id}/mods`}
          state={review}
          aria-label={`Review pack version for ${backup.name} · ${new Date(backup.createdAt).toLocaleString()}`}
          className="inline-flex min-h-11 items-center text-subhead font-medium text-label underline underline-offset-4"
        >
          Review pack version
        </Link>
      ) : null}
    </div>
  );
}
