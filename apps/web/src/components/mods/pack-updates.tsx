import { useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  canPerformPowerAction,
  parseModrinthReference,
  requiresJava25,
  type ModpackDetail,
  type Server,
} from '@platter/shared';
import { ErrorState } from '@/components/common/error-state';
import { PageAction, pageActionClass } from '@/components/layout/page-header';
import { ModIcon } from '@/components/mods/mod-card';
import { PackVersion, packTarget, type PackTarget } from '@/components/mods/pack-version';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useModpackVersions, usePinModpack, useServerModpack } from '@/hooks';
import { errorMessage } from '@/lib/api-client';

function comparison(detail: ModpackDetail, pinned: boolean) {
  if (!detail.versions.length && !detail.update)
    return 'No compatible versions found. Check the pack’s Minecraft version and loader on Modrinth.';
  if (!detail.current)
    return pinned
      ? 'Modrinth could not match the configured version. Check the target carefully before pinning.'
      : 'This server has no pinned version. Choose one to keep the same build across starts.';
  if (detail.update) return `A newer stable release is available · ${detail.update.versionNumber}`;
  return 'No newer stable release matches this Minecraft version and loader.';
}

export function PackUpdates({ server }: { server: Server }) {
  const artwork = useServerModpack(server.id);
  const check = useModpackVersions(server);
  const pin = usePinModpack(server);
  const [target, setTarget] = useState<PackTarget | null>(null);
  const [review, setReview] = useState(false);
  const checkButton = useRef<HTMLButtonElement>(null);
  const { MODRINTH_MODPACK, MODRINTH_VERSION, VERSION, MODRINTH_LOADER } = server.variables;
  const detail = check.isSuccess && !check.isFetching ? check.data : null;
  const project = detail?.project ?? artwork.data?.modpack;
  const ref = parseModrinthReference(MODRINTH_MODPACK ?? '');
  const pinLabel = MODRINTH_VERSION?.trim() || ref?.version;
  const configured = detail?.current?.versionNumber || pinLabel || 'Unpinned';
  const title = project?.title || ref?.ref || 'Modrinth';
  const canPin =
    server.permissions.includes('server.update') && server.permissions.includes('files.write');
  const idle = canPerformPowerAction(server.status, 'start');
  const chosen = target ?? packTarget(detail?.update ?? null);
  const { version, loader, gameVersion } = chosen;
  const alternatives =
    detail?.versions.filter((item) => item.id !== (detail.current?.id ?? pinLabel)) ?? [];
  const isUpdate = version && detail?.update?.id === version.id;
  const older =
    version &&
    detail?.current &&
    Date.parse(version.datePublished) < Date.parse(detail.current.datePublished);
  const blocker = !idle
    ? 'Stop the server before changing the pack version.'
    : !version
      ? 'Choose a target version to review the change.'
      : !loader || !gameVersion
        ? 'This build needs a single Minecraft version and loader. Choose another version.'
        : null;

  function refresh() {
    setReview(false);
    pin.reset();
    setTarget(null);
    void check.refetch();
  }

  function save() {
    if (!detail || !version || !loader || blocker || !canPin || pin.isPending) return;
    pin.mutate(
      { projectId: detail.project.id, versionId: version.id, gameVersion, loader },
      {
        onSettled: () => {
          setReview(false);
          requestAnimationFrame(() => checkButton.current?.focus());
        },
      },
    );
  }
  return (
    <section aria-labelledby="pack-heading" className="flex min-w-0 flex-col gap-4 wrap-anywhere">
      <h2 className="text-title-2 text-label" id="pack-heading">
        Modrinth pack
      </h2>
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex min-w-0 flex-auto items-center gap-4">
          <ModIcon iconUrl={project?.iconUrl ?? null} title={title} size="lg" />
          <div className="min-w-0">
            <h3 className="font-sans text-title-3 font-semibold text-label">{title}</h3>
            <p className="text-subhead text-label-secondary tabular">
              Configured · {configured}
              {VERSION && VERSION !== 'LATEST' ? ` · Minecraft ${VERSION}` : ''}
              {MODRINTH_LOADER ? ` · ${MODRINTH_LOADER}` : ''}
              {requiresJava25(VERSION ?? '') ? ' · Java 25 required' : ''}
            </p>
          </div>
        </div>
        <PageAction
          ref={checkButton}
          isLoading={check.isFetching}
          disabled={check.isFetching || pin.isPending}
          variant="outline"
          onClick={refresh}
        >
          Check for pack updates
        </PageAction>
      </div>
      <div role="status" className="max-w-prose text-subhead text-label-secondary">
        {check.isFetching
          ? 'Checking Modrinth for compatible versions…'
          : pin.isSuccess
            ? 'Version pinned. Start the server to apply it, then check the console for installation progress.'
            : detail
              ? comparison(detail, !!pinLabel)
              : null}
      </div>
      {check.isError ? (
        <ErrorState
          variant="inline"
          error={check.error}
          title="Could not check pack versions"
          onRetry={refresh}
        />
      ) : null}
      {pin.isError ? (
        <p className="text-subhead text-danger" role="alert">
          {errorMessage(pin.error)} Check for pack updates again before retrying.
        </p>
      ) : null}
      {detail && detail.versions.length > 0 && !pin.isError && !pin.isSuccess ? (
        <div className="flex min-w-0 flex-col gap-4 border-t border-separator pt-4">
          {!canPin ? (
            <p className="text-subhead text-label-secondary">
              Changing the pack requires permission to update the server and write files.
            </p>
          ) : alternatives.length === 0 ? (
            <p className="text-subhead text-label-secondary">
              There are no other compatible versions to choose from.
            </p>
          ) : (
            <>
              <PackVersion
                label="Target version"
                versions={alternatives}
                target={chosen}
                onChange={setTarget}
              />
              {version ? (
                <a
                  className="inline-flex min-h-11 items-center self-start text-subhead text-label-secondary underline underline-offset-4"
                  href={`${detail.project.url}/version/${version.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View this version on Modrinth
                </a>
              ) : null}
              <p className="max-w-prose text-subhead text-label-secondary">
                Back up the world before changing versions. The server applies the pack on its next
                start.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <AlertDialog
                  open={review}
                  onOpenChange={({ open }) => {
                    if (!pin.isPending) setReview(open);
                  }}
                >
                  <AlertDialogTrigger asChild>
                    <PageAction
                      disabled={!!blocker}
                      aria-describedby={blocker ? 'pack-blocker' : undefined}
                    >
                      {isUpdate ? 'Review update' : 'Review change'}
                    </PageAction>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle className="font-sans text-title-3 font-semibold wrap-anywhere">
                        Change the pack on {server.name}?
                      </AlertDialogTitle>
                      <AlertDialogDescription className="wrap-anywhere">
                        {title} · {configured} → {version?.versionNumber}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogBody>
                      <div className="flex flex-col gap-3 text-subhead text-label-secondary wrap-anywhere">
                        <p className="font-medium text-label">
                          Minecraft {gameVersion} · {loader} · {version?.versionType} ·{' '}
                          {version?.id}
                          {requiresJava25(gameVersion) ? ' · Java 25 required' : ''}
                        </p>
                        {older ? (
                          <p>
                            This is an older build. Worlds saved by newer versions may no longer
                            load.
                          </p>
                        ) : null}
                        <p>
                          Changing mods can remove blocks and items from the world. Make a backup
                          first. Players should switch to the same pack version.
                        </p>
                        <p>
                          Pinning saves the version. Installation starts the next time you start the
                          server.
                        </p>
                        {blocker ? <p role="alert">{blocker}</p> : null}
                      </div>
                    </AlertDialogBody>
                    <AlertDialogFooter>
                      <AlertDialogCancel className={pageActionClass} disabled={pin.isPending}>
                        Cancel
                      </AlertDialogCancel>
                      <AlertDialogAction
                        className={pageActionClass}
                        disabled={!!blocker || pin.isPending}
                        isLoading={pin.isPending}
                        onClick={save}
                      >
                        Pin version
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
                {server.permissions.includes('backups.read') ? (
                  <Link
                    className="inline-flex min-h-11 items-center text-subhead text-label-secondary underline underline-offset-4"
                    to={`/servers/${server.id}/backups`}
                  >
                    Open backups
                  </Link>
                ) : null}
                {blocker ? (
                  <p id="pack-blocker" className="text-subhead text-label-secondary">
                    {blocker}
                  </p>
                ) : null}
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
