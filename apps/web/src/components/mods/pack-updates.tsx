import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { z } from 'zod';
import {
  canPerformPowerAction,
  idSchema,
  modpackProjectIdSchema,
  modpackVersionIdSchema,
  parseModrinthReference,
  type ModpackDetail,
  type Server,
} from '@platter/shared';
import { Field, FieldLabel, FieldHelper, FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { WorldVersionCheck } from '@/components/servers/world-version';
import { backupPin, backupReview } from '@/components/servers/backup-pack';
import { ErrorState } from '@/components/common/error-state';
import { PageAction, pageActionClass } from '@/components/layout/page-header';
import { PackFileCheck } from '@/components/mods/pack-file-check';
import {
  PackReleaseNotes,
  releaseHistory,
  skipWarning,
} from '@/components/mods/pack-release-notes';
import { PackComparison } from '@/components/mods/pack-comparison';
import { ModIcon } from '@/components/mods/mod-card';
import { packMemoryHint, packRuntime } from '@/components/mods/pack-runtime';
import { PackVersion, packTarget, packLoaderName } from '@/components/mods/pack-version';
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
import {
  isBackupActive,
  useBackups,
  useCreateBackup,
  useModpackVersions,
  usePinModpack,
  useServerModpack,
} from '@/hooks';
import { errorMessage } from '@/lib/api-client';

function comparison(detail: ModpackDetail, pinned: boolean, canPin: boolean) {
  if (!detail.versions.length && !detail.update)
    return 'No compatible versions found. Check the pack’s Minecraft version and loader on Modrinth.';
  if (!detail.current && !canPin)
    return pinned ? 'Configured version unknown.' : 'This server has no pinned version.';
  if (!detail.current)
    return pinned
      ? 'Modrinth could not match the configured version. Check the target carefully before pinning.'
      : 'This server has no pinned version. Choose one to keep the same build across starts.';
  if (detail.update) return `A newer stable release is available · ${detail.update.versionNumber}`;
  return 'No newer stable release matches this Minecraft version and loader.';
}

/** The server always resolves the configured project. Never send a pasted URL or
 * its tracking parameters to the API as a release label. */
function exactReference(input: string, project?: ModpackDetail['project']) {
  const text = input.trim();
  if (!text) return null;
  if (/[:/]/.test(text)) {
    const link = parseModrinthReference(text.includes('://') ? text : `https://${text}`);
    if (
      !link?.version ||
      !project ||
      (link.ref !== project.id && link.ref.toLowerCase() !== project.slug.toLowerCase())
    )
      return null;
    return link.version;
  }
  return text.length <= 64 && !/[?#\\]/.test(text) && text !== '.' && text !== '..' ? text : null;
}

function ExactPackVersion({
  project,
  pending,
  selected,
  onSearch,
  onReset,
}: {
  project: ModpackDetail['project'];
  pending: boolean;
  selected?: string;
  onSearch: (version: string) => void;
  onReset: () => void;
}) {
  const [text, setText] = useState(selected ?? '');
  const requested = exactReference(text, project);
  const invalid = text.trim().length > 0 && !requested;
  return (
    <details className="max-w-xl">
      <summary className="min-h-11 cursor-pointer py-3 text-subhead font-medium text-label underline underline-offset-4">
        Find a specific version
      </summary>
      <form
        className="mt-1 flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (requested && !pending) onSearch(requested);
        }}
      >
        <Field invalid={invalid}>
          <FieldLabel>Version ID, number or link</FieldLabel>
          <Input
            autoComplete="off"
            className="min-h-11"
            maxLength={400}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {invalid ? (
            <FieldError>
              Enter a release number, an ID or a Modrinth version link for {project.title}.
            </FieldError>
          ) : (
            <FieldHelper>
              Use the version ID from your previous installation to find an older build.
            </FieldHelper>
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <PageAction
            type="submit"
            variant="outline"
            className="min-h-11"
            disabled={!requested || pending}
          >
            Find version
          </PageAction>
          {selected ? (
            <PageAction
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={pending}
              onClick={() => {
                setText('');
                onReset();
              }}
            >
              Recent versions
            </PageAction>
          ) : null}
        </div>
      </form>
    </details>
  );
}

/** Only a backup requested in this review can count as its completed backup. */
function useReviewBackup(server: Server, reviewing: boolean, recovering: boolean) {
  const permitted =
    server.permissions.includes('backups.create') && server.permissions.includes('backups.read');
  const list = useBackups(server.id, {
    enabled: recovering || (reviewing && permitted),
    pollActive: true,
  });
  const create = useCreateBackup(server.id);
  const rows = list.data?.data ?? [];
  const requested = create.data && rows.find((row) => row.id === create.data.id);
  const active = rows.find(isBackupActive);
  const busy = create.isPending || !!active;
  const failed =
    create.isError || requested?.status === 'failed' || (create.isSuccess && !requested);
  const completed = requested?.status === 'completed';
  const checking = list.isPending || list.isFetching || list.isPaused;
  const blocked = permitted
    ? busy || checking || (!create.isIdle && (!completed || list.isError))
    : !create.isIdle;

  function takeBackup() {
    if (!permitted || !list.isSuccess || list.isFetching || busy || completed) return;
    create.mutate({ name: 'Before a Modrinth pack change', locked: false, ignore: [] });
  }

  let message = '';
  if (!permitted) {
    if (blocked) message = 'Ask an operator with backup access to verify the backup.';
  } else if (list.isError) message = 'Could not check the backup status.';
  else if (checking && !busy) message = 'Checking backups…';
  else if (busy)
    message =
      active?.status === 'restoring'
        ? 'A restore is in progress. Wait until it finishes.'
        : 'A backup is in progress. Wait until it finishes.';
  else if (create.isError) message = `Could not start the backup. ${errorMessage(create.error)}`;
  else if (failed)
    message = requested
      ? 'The backup failed. Try taking another backup.'
      : 'The requested backup is missing. Take another backup.';
  else if (completed) {
    const when = new Date(requested.completedAt ?? requested.createdAt).toLocaleString();
    message = requested.error
      ? `Backup completed ${when} with a warning. ${requested.error}`
      : `Backup completed ${when}.`;
  }

  return {
    blocked,
    starting: create.isPending,
    message,
    takeBackup,
    failed,
    list,
    showAction: permitted && (!completed || list.isError),
    disabled: !list.isSuccess || checking || busy || completed,
    resetFinished() {
      if (completed || failed) create.reset();
    },
    reset: create.reset,
  };
}

interface PackUpdatesProps {
  server: Server;
  dailyChecks?: ReactNode;
}

export function PackUpdates({ server, dailyChecks }: PackUpdatesProps) {
  // Never carry a selection, dialog or backup request between servers.
  return <ServerPackUpdates key={server.id} server={server} dailyChecks={dailyChecks} />;
}

const packSuggestion = z.object({
  packUpdate: z.object({
    serverId: idSchema,
    projectId: modpackProjectIdSchema,
    expectedVersion: modpackVersionIdSchema,
    versionId: modpackVersionIdSchema,
  }),
});

function ServerPackUpdates({ server, dailyChecks }: PackUpdatesProps) {
  const location = useLocation();
  const [request, setRequest] = useState(() => backupReview(server, location.state));
  const recovery = backupReview(server, request);
  const artwork = useServerModpack(server.id);
  // History identifies a previous suggestion. Resolve the server's own
  // current catalog again and never use navigation state to stage a change.
  const [suggestion, setSuggestion] = useState(() => {
    if (request) return null;
    const parsed = packSuggestion.safeParse(location.state);
    return parsed.success && parsed.data.packUpdate.serverId === server.id
      ? parsed.data.packUpdate
      : null;
  });
  const { MODRINTH_MODPACK, MODRINTH_VERSION, VERSION, MODRINTH_LOADER } = server.variables;
  const ref = parseModrinthReference(MODRINTH_MODPACK ?? '');
  const pinLabel = MODRINTH_VERSION?.trim() || ref?.version;
  // Fleet checks return a canonical ID. A legacy release number needs a
  // fresh catalog lookup before we can compare it with that ID.
  const oldPin =
    suggestion &&
    (!pinLabel ||
      (modpackVersionIdSchema.safeParse(pinLabel).success &&
        suggestion.expectedVersion !== pinLabel));
  const check = useModpackVersions(server, !!suggestion && !oldPin);
  const pin = usePinModpack(server);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [lookupProject, setLookupProject] = useState<ModpackDetail['project']>();
  const [review, setReview] = useState(false);
  const [outdated, setOutdated] = useState<string | null>(null);
  const backup = useReviewBackup(server, review, !!recovery);
  // History carries IDs only. Get the archive name from a permitted server
  // response, and revoke the hint if the archive no longer matches.
  const archive = recovery
    ? backup.list.data?.data.find(
        (row) => row.serverId === server.id && row.id === recovery.backupId,
      )
    : undefined;
  const archivePin = backupPin(archive ?? null);
  const archiveVerified =
    !!recovery &&
    backup.list.isSuccess &&
    archivePin?.project === recovery.project &&
    archivePin.version === recovery.version;
  const waitingForBackup = !!recovery && !archiveVerified;
  const checkButton = useRef<HTMLButtonElement>(null);
  const lookupStatus = useRef<HTMLDivElement>(null);
  const reviewBody = useRef<HTMLDivElement>(null);
  const backupStatus = useRef<HTMLParagraphElement>(null);
  // Focus after the mutation has rendered its status and disabled the launch button.
  useEffect(() => {
    if (backup.starting) backupStatus.current?.focus();
  }, [backup.starting]);

  const result = check.isSuccess && !check.isFetching ? check.data : null;
  const found = packTarget(result?.versions[0] ?? null);
  // A backup records only the configured IDs. Recheck the exact release against
  // this server. Never offer a recommended release in place of a missing one.
  const mismatch =
    recovery &&
    result &&
    (result.project.id !== recovery.project ||
      (result.current && result.current.id !== recovery.expectedVersion) ||
      found.version?.id !== recovery.version ||
      found.gameVersion !== VERSION ||
      found.loader !== MODRINTH_LOADER);
  const expired = !!request && !recovery && !pin.isSuccess;
  const staleSuggestion =
    suggestion &&
    !pin.isSuccess &&
    (oldPin ||
      check.configChanged ||
      (result &&
        (result.project.id !== suggestion.projectId ||
          result.current?.id !== suggestion.expectedVersion ||
          result.update?.id !== suggestion.versionId)));
  const detail =
    mismatch || expired || waitingForBackup || outdated || staleSuggestion ? null : result;
  // A reappearing archive or restored permission is not a new confirmation.
  // Discard the open state while the dialog is unmounted.
  useEffect(() => {
    if (review && !detail) setReview(false);
  }, [detail, review]);
  const project = detail?.project ?? artwork.data?.modpack;
  const configured = detail?.current?.versionNumber || pinLabel || 'Unpinned';
  const title = project?.title || ref?.ref || 'Modrinth';
  const canPin =
    server.permissions.includes('server.update') && server.permissions.includes('files.write');
  const idle = canPerformPowerAction(server.status, 'start');
  const alternatives =
    detail?.versions.filter(
      (item) =>
        item.id !== (detail.current?.id ?? pinLabel) && (!recovery || item.id === recovery.version),
    ) ?? [];
  // An exact lookup puts its result first. Verify it before allowing review:
  // an older API could ignore the query and return its usual recommendations.
  const wanted = check.requestedVersion;
  const first = detail?.versions[0];
  const match =
    wanted &&
    first &&
    (first.id === wanted || (!/^[a-zA-Z0-9]{8}$/.test(wanted) && first.versionNumber === wanted))
      ? first
      : null;
  const exactCurrent = match && match.id === (detail?.current?.id ?? pinLabel);
  const explicit = targetId ?? (wanted ? (match?.id ?? '') : null);
  const chosen = packTarget(
    explicit === null
      ? (detail?.update ?? null)
      : (alternatives.find((item) => item.id === explicit) ?? null),
  );
  const { version, loader, gameVersion } = chosen;
  const notes = useMemo(() => releaseHistory(detail, version), [detail, version]);
  // A legacy pin can use inferred release metadata for archives only.
  const canCheckConfig =
    gameVersion === VERSION?.trim() &&
    loader === MODRINTH_LOADER?.trim().toLowerCase() &&
    server.permissions.includes('server.view') &&
    server.permissions.includes('files.read') &&
    ['running', 'offline', 'crashed', 'install_failed'].includes(server.status);
  const metadataAvailable =
    detail?.current?.fileChecksAvailable !== false && version?.fileChecksAvailable !== false;
  const comparisonInput =
    version &&
    loader &&
    gameVersion &&
    detail?.current &&
    detail.current.id === MODRINTH_VERSION &&
    version.id !== detail.current.id &&
    !pin.isPending &&
    server.status !== 'suspended'
      ? {
          projectId: detail.project.id,
          expectedVersion: detail.current.id,
          versionId: version.id,
          loader,
          gameVersion,
          currentSize: detail.current.size,
          targetSize: version.size,
        }
      : null;
  const currentJava = server.variables.JAVA_VERSION;
  const runtime = packRuntime(gameVersion, currentJava);
  const duplicateNumber = version && detail?.current?.versionNumber === version.versionNumber;
  const isUpdate = version && detail?.update?.id === version.id;
  const older =
    version &&
    detail?.current &&
    Date.parse(version.datePublished) < Date.parse(detail.current.datePublished);
  const unknownTarget =
    !detail?.current && (!VERSION || ['LATEST', 'SNAPSHOT'].includes(VERSION) || !MODRINTH_LOADER);
  const blocker = !idle
    ? 'Stop the server before changing the pack version.'
    : !version
      ? targetId
        ? 'Your previous choice is no longer available. Choose another version.'
        : 'Choose a target version to review the change.'
      : !loader || !gameVersion
        ? 'This build needs a single Minecraft version and loader. Choose another version.'
        : null;

  const { isSuccess, reset } = pin;
  useEffect(() => {
    // A start ends the instruction to start, even if the game stops again later.
    if (isSuccess && !idle) reset();
  }, [idle, isSuccess, reset]);

  function lookupMessage() {
    if (outdated) return outdated;
    if (staleSuggestion)
      return 'This update has changed since you checked the server list. Check for pack updates again.';
    if (expired) return 'The server settings or your access changed. Check for pack updates again.';
    if (waitingForBackup)
      return backup.list.isFetching
        ? 'Checking the backup record…'
        : 'The backup could not be verified. Return to Backups to check the archive.';
    if (result && server.status === 'suspended')
      return 'Pack changes are unavailable while the server is suspended.';
    if (result && !canPin) {
      const access = 'Read-only access.';
      return server.permissions.includes('server.view') && detail
        ? access + ' ' + comparison(detail, !!pinLabel, false)
        : access;
    }
    if (check.isFetching) return 'Checking Modrinth for compatible versions…';
    if (check.isError)
      return wanted
        ? 'Check the version ID or return to recent versions.'
        : 'No versions to review. Check Modrinth again.';
    if (mismatch)
      return 'Could not verify the backup version for this pack, Minecraft version and loader. Check again or try recent versions.';
    if (pin.isSuccess && idle && pin.variables.versionId === MODRINTH_VERSION)
      return 'Version pinned. Start the server to apply it, then check the console for installation progress.';
    if (!detail) return null;
    if (!wanted || targetId !== null) return comparison(detail, !!pinLabel, canPin);
    if (exactCurrent) return 'This version is already configured.';
    if (recovery && match) return 'This release matches the backup record.';
    if (!match) return 'That release was not found. Check the version ID or try recent versions.';
    return `Found ${match.versionNumber} · ID ${match.id}. Review it before changing the server.`;
  }

  function refresh() {
    if (
      check.isFetching ||
      pin.isPending ||
      waitingForBackup ||
      (recovery && backup.list.isFetching)
    )
      return;
    setReview(false);
    setOutdated(null);
    setSuggestion(null);
    backup.resetFinished();
    pin.reset();
    checkButton.current?.focus();
    if (expired) setRequest(null);
    check.run(expired ? undefined : (recovery?.version ?? check.requestedVersion));
  }

  function findVersion(requested?: string) {
    if (check.isFetching || pin.isPending || !canPin) return;
    // The form can disappear during lookup. Keep focus on the stable result
    // region so Enter and Recent versions both announce what happened.
    lookupStatus.current?.focus();
    setOutdated(null);
    setSuggestion(null);
    setRequest(null);
    if (detail) setLookupProject(detail.project);
    setTargetId(null);
    setReview(false);
    backup.resetFinished();
    pin.reset();
    check.run(requested);
  }

  function save() {
    if (!detail || !version || !loader || blocker || backup.blocked || !canPin || pin.isPending)
      return;
    pin.mutate(
      { projectId: detail.project.id, versionId: version.id, gameVersion, loader },
      {
        onSuccess: () => {
          setRequest(null);
          setSuggestion(null);
          setTargetId(null);
          backup.reset();
        },
        onSettled: () => {
          setReview(false);
          requestAnimationFrame(() => checkButton.current?.focus());
        },
      },
    );
  }
  return (
    <section
      aria-labelledby="pack-heading"
      className="flex max-w-2xl min-w-0 flex-col gap-4 wrap-anywhere"
    >
      <h2 className="text-title-2 text-label" id="pack-heading">
        Modrinth pack
      </h2>
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex min-w-0 flex-auto flex-wrap items-center gap-4">
          <ModIcon iconUrl={project?.iconUrl ?? null} title={title} size="lg" />
          <div className="min-w-0 flex-1 basis-48">
            <h3 className="font-sans text-title-3 font-semibold text-label">{title}</h3>
            <p className="text-subhead text-label-secondary tabular">
              Configured · {configured}
              {VERSION && VERSION !== 'LATEST' ? ` · Minecraft ${VERSION}` : ''}
              {MODRINTH_LOADER ? ` · ${packLoaderName(MODRINTH_LOADER)}` : ''}
              {currentJava ? ` · Java ${currentJava}` : ''}
            </p>
          </div>
        </div>
        <PageAction
          ref={checkButton}
          isLoading={check.isFetching}
          disabled={pin.isPending || waitingForBackup || (!!recovery && backup.list.isFetching)}
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
          variant="outline"
          onClick={refresh}
        >
          {recovery ? 'Check backup version' : 'Check for pack updates'}
        </PageAction>
      </div>
      {dailyChecks}
      {recovery ? (
        <div className="flex flex-wrap items-center gap-x-4 text-subhead text-label-secondary">
          {archiveVerified && archive ? (
            <div className="min-w-0 max-w-prose">
              <p className="font-medium text-label">{archive.name}</p>
              <time dateTime={archive.createdAt}>
                {new Date(archive.createdAt).toLocaleString()}
              </time>
              <p>
                {detail ? (
                  'This version'
                ) : (
                  <>
                    Version{' '}
                    <strong className="font-mono font-medium text-label">{recovery.version}</strong>
                  </>
                )}{' '}
                was configured at backup time. The installed version may differ.
              </p>
            </div>
          ) : !backup.list.isFetching ? (
            <Link
              to={`/servers/${server.id}/backups`}
              className="inline-flex min-h-11 items-center text-label underline underline-offset-4"
            >
              Open backups
            </Link>
          ) : null}
          <PageAction
            variant="ghost"
            className="h-auto min-h-11 max-w-full px-0 py-2 whitespace-normal underline underline-offset-4"
            disabled={check.isFetching || pin.isPending}
            onClick={() => findVersion()}
          >
            Recent versions
          </PageAction>
        </div>
      ) : null}
      <div
        role="status"
        ref={lookupStatus}
        tabIndex={-1}
        className="max-w-prose text-subhead text-label-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {lookupMessage()}
      </div>
      {detail && !recovery && !pin.isPending && !pin.isError && !pin.isSuccess ? (
        <PackFileCheck
          server={server}
          current={detail.current}
          projectId={detail.project.id}
          returnFocus={checkButton}
        />
      ) : null}
      {!recovery &&
      canPin &&
      !pin.isSuccess &&
      !pin.isError &&
      (detail || (wanted && lookupProject)) ? (
        <ExactPackVersion
          project={detail?.project ?? lookupProject!}
          pending={check.isFetching || pin.isPending}
          selected={wanted}
          onSearch={findVersion}
          onReset={() => findVersion()}
        />
      ) : null}
      {check.isError ? (
        <ErrorState
          variant="inline"
          error={check.error}
          title={wanted ? 'Could not find this version' : 'Could not check pack versions'}
          recovery="Check Modrinth again before changing the pack version."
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
              Comparing or changing the pack requires permission to update the server and write
              files.
            </p>
          ) : alternatives.length === 0 ? (
            <p className="text-subhead text-label-secondary">
              There are no other compatible versions to choose from.
            </p>
          ) : (
            <>
              <PackVersion
                label={recovery ? 'Backup version' : 'Target version'}
                fixed={!!recovery}
                javaVersion={currentJava}
                memoryHint={packMemoryHint(server.limits.memoryMb, server.variables)}
                projectTitle={title}
                versions={alternatives}
                target={chosen}
                onChange={(next) => {
                  backup.resetFinished();
                  setTargetId(next.version?.id ?? null);
                }}
              />
              {notes ? (
                <PackReleaseNotes key={version?.id} projectId={detail.project.id} history={notes} />
              ) : null}
              {version ? (
                <a
                  className="inline-flex min-h-11 items-center self-start text-subhead text-label-secondary underline underline-offset-4"
                  href={`https://modrinth.com/modpack/${detail.project.id}/version/${version.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View this version on Modrinth
                </a>
              ) : null}
              {comparisonInput ? (
                <PackComparison
                  key={JSON.stringify([
                    server.id,
                    comparisonInput,
                    metadataAvailable,
                    canCheckConfig,
                  ])}
                  canCheckConfig={canCheckConfig}
                  serverId={server.id}
                  metadataAvailable={metadataAvailable}
                  onExpired={setOutdated}
                  returnFocus={checkButton}
                  input={comparisonInput}
                />
              ) : null}
              <p className="max-w-prose text-subhead text-label-secondary">
                Back up the world before changing versions. The server applies the pack on its next
                start.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <AlertDialog
                  open={review}
                  onOpenChange={({ open }) => {
                    if (pin.isPending) return;
                    if (!open) backup.resetFinished();
                    setReview(open);
                  }}
                >
                  <AlertDialogTrigger asChild>
                    <PageAction
                      className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
                      disabled={!!blocker}
                      aria-describedby={blocker ? 'pack-blocker' : undefined}
                    >
                      {isUpdate ? 'Review update' : 'Review change'}
                    </PageAction>
                  </AlertDialogTrigger>
                  <AlertDialogContent className="[--space:min(1.5rem,5vw)]">
                    <AlertDialogHeader>
                      <AlertDialogTitle className="font-sans text-title-3 font-semibold">
                        Change pack version?
                      </AlertDialogTitle>
                    </AlertDialogHeader>
                    <AlertDialogBody
                      ref={reviewBody}
                      tabIndex={0}
                      role="region"
                      aria-label="Version change details"
                      className="focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
                    >
                      <div className="flex flex-col gap-3 text-subhead text-label-secondary wrap-anywhere">
                        <AlertDialogDescription className="text-subhead text-label">
                          Make a backup first. Changing mods can remove blocks and items from the
                          world.
                        </AlertDialogDescription>
                        {notes && notes.skipped > 0 ? (
                          <p className="font-medium text-label">
                            {skipWarning(notes.skipped)} Cancel to check the release notes for extra
                            steps.
                          </p>
                        ) : null}
                        {unknownTarget ? (
                          <p className="font-medium text-label">
                            Platter cannot verify what this server last ran. Check the Minecraft
                            version and loader against your world before pinning this build.
                          </p>
                        ) : null}
                        {older ? (
                          <p>
                            This is an older build. Worlds saved by newer versions may no longer
                            load.
                          </p>
                        ) : null}
                        <p>
                          The server will install this pack the next time you start it. Players
                          should switch to the same version.
                        </p>
                        <div>
                          <p className="font-medium text-label">{server.name}</p>
                          <p>
                            {title} · {configured}
                            {duplicateNumber ? ` (ID ${detail.current?.id})` : ''} →{' '}
                            {version?.versionNumber}
                          </p>
                          <p>
                            Minecraft {gameVersion} · {packLoaderName(loader)} ·{' '}
                            {version?.versionType === 'release' ? 'Stable' : version?.versionType} ·
                            ID {version?.id}
                            {' · '}
                            {runtime.label}
                          </p>
                          {currentJava && currentJava !== runtime.selected ? (
                            <p>
                              The next start will switch from Java {currentJava} to Java{' '}
                              {runtime.selected}.
                            </p>
                          ) : null}
                          {runtime.warning ? <p>{runtime.warning}</p> : null}
                        </div>
                        {review && !pin.isPending ? (
                          <WorldVersionCheck
                            server={server}
                            backups={backup.list.data?.data}
                            reviewVersion={gameVersion}
                            fallback={reviewBody}
                          />
                        ) : null}
                        <div className="flex flex-col items-start gap-2">
                          <p>
                            {recovery
                              ? 'Check that this version matches your restored files. Pinning it does not restore any files.'
                              : 'Backups save files only. To roll back, restore the backup and pin the previous pack version before starting the server.'}
                          </p>
                          <p
                            id="backup-status"
                            role="status"
                            ref={backupStatus}
                            tabIndex={-1}
                            className="empty:hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          >
                            {backup.message}
                          </p>
                          {backup.showAction ? (
                            backup.list.isError ? (
                              <PageAction
                                className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
                                variant="outline"
                                disabled={backup.list.isFetching}
                                onClick={() => void backup.list.refetch()}
                              >
                                Check backup status
                              </PageAction>
                            ) : (
                              <PageAction
                                className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
                                variant="outline"
                                disabled={!!blocker || pin.isPending || backup.disabled}
                                onClick={backup.takeBackup}
                              >
                                {backup.failed ? 'Retry backup' : 'Take a backup'}
                              </PageAction>
                            )
                          ) : null}
                        </div>
                        {blocker ? <p role="alert">{blocker}</p> : null}
                      </div>
                    </AlertDialogBody>
                    <AlertDialogFooter>
                      <AlertDialogCancel className={pageActionClass} disabled={pin.isPending}>
                        Cancel
                      </AlertDialogCancel>
                      <AlertDialogAction
                        className={pageActionClass}
                        disabled={!!blocker || backup.blocked || pin.isPending}
                        aria-describedby={backup.blocked ? 'backup-status' : undefined}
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
