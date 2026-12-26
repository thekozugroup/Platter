import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  minecraftReleaseSchema,
  worldVersionSchema,
  type Backup,
  type Server,
  type WorldVersion,
} from '@platter/shared';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api-client';

type Check =
  | { state: 'idle' | 'checking' }
  | { state: 'error'; message: string }
  | { state: 'done'; report: WorldVersion };

const action = 'h-auto min-h-11 max-w-full px-4 py-2 text-subhead whitespace-normal wrap-anywhere';

function problem(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'You need permission to view the server and read its files.';
    if (error.status === 409)
      return 'The server changed or is busy. Check again when it is stopped.';
    if (error.status === 429) return 'Too many checks. Wait a minute before trying again.';
  }
  return 'Could not check the saved version. Try again when the server is stopped.';
}

const missingVersion = {
  missing: 'No primary save found. Check the world settings and files.',
  ambiguous: 'Could not identify the primary save. Check the world settings.',
  unsupported:
    'This save has no supported Minecraft release label. Check which game last saved it.',
  unavailable: 'Could not read the save’s version. Check the files or ask your host for help.',
};

function Report({ report, reviewVersion }: { report: WorldVersion; reviewVersion?: string }) {
  const target = report.targetVersion;
  const known = report.status === 'known';
  const relation = known && target ? report.relation : 'unknown';
  const description = {
    newer: [
      'The save is newer than the configured game.',
      'Starting an older game can damage the world. Keep a backup and review the versions first.',
    ],
    older: [
      'The save is older than the configured game.',
      'Starting the server may upgrade the world. Back up first.',
    ],
    same: [
      'The versions match.',
      'Mods and settings can still affect the world. Back up before making changes.',
    ],
    unknown: [
      'The versions could not be compared.',
      'Check which Minecraft version will run and back up before starting.',
    ],
  };
  const [summary, guidance] = description[relation];
  return (
    <>
      {known ? (
        <>
          <p className="text-label">
            <span className="font-medium">{summary}</span> {guidance}
          </p>
          <p>Saved version · Minecraft {report.version}</p>
          <p>
            {target
              ? `Configured game · Minecraft ${target}`
              : 'No fixed Minecraft release configured.'}
          </p>
          {reviewVersion && reviewVersion !== target ? (
            <p>Check the selected pack’s Minecraft version separately.</p>
          ) : null}
        </>
      ) : (
        <p className="font-medium text-label">{missingVersion[report.status]}</p>
      )}
      <p className="text-footnote">
        Primary world metadata only. The game that ran may differ. Checked{' '}
        <time dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString()}</time>
      </p>
    </>
  );
}

type Props = {
  server: Pick<
    Server,
    'id' | 'updatedAt' | 'containerId' | 'blueprintKey' | 'permissions' | 'status' | 'variables'
  >;
  restoring?: boolean;
  backups?: readonly Pick<Backup, 'status' | 'lastRestoredAt'>[];
  reviewVersion?: string;
  fallback: React.RefObject<HTMLElement | null>;
};

export function WorldVersionCheck({ restoring, ...props }: Props) {
  const { server } = props;
  if (
    restoring ||
    props.backups?.some((row) => row.status === 'restoring') ||
    server.blueprintKey !== 'minecraft-java' ||
    !['offline', 'crashed', 'install_failed'].includes(server.status) ||
    !server.permissions.includes('server.view') ||
    !server.permissions.includes('files.read')
  )
    return null;
  return <StoppedWorldCheck {...props} />;
}

// The enclosing dialog attaches its body ref after child layout effects run.
function returnFocus(fallback: Props['fallback']) {
  if (document.activeElement === document.body) fallback.current?.focus();
}

function StoppedWorldCheck({
  server,
  backups = [],
  reviewVersion,
  fallback,
}: Omit<Props, 'restoring'>) {
  const { VERSION, LEVEL, OVERRIDE_SERVER_PROPERTIES, MODRINTH_VERSION } = server.variables;
  const scope = JSON.stringify([
    server.id,
    server.updatedAt,
    server.status,
    server.containerId,
    VERSION,
    LEVEL,
    OVERRIDE_SERVER_PROPERTIES,
    MODRINTH_VERSION,
    // Another restore may complete between polls without changing the server settings.
    backups.flatMap((row) => row.lastRestoredAt ?? []),
    reviewVersion,
  ]);
  const session = api.sessionSignal;
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const trigger = useRef<HTMLButtonElement>(null);
  const active = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const hint = useId();

  useLayoutEffect(() => {
    const node = panel.current;

    const cancel = () => {
      active.current?.abort();
      active.current = null;
    };
    const clear = () => {
      cancel();
      if (node?.contains(document.activeElement)) trigger.current?.focus();
      setCheck({ state: 'idle' });
    };
    clear();
    session.addEventListener('abort', clear);
    return () => {
      cancel();
      session.removeEventListener('abort', clear);
      if (node?.contains(document.activeElement)) {
        queueMicrotask(() => returnFocus(fallback));
      }
    };
  }, [scope, session, fallback]);

  useLayoutEffect(() => {
    if (check.state !== 'done' && check.state !== 'error') return;
    // Don't pull users back if they moved away while the check was pending.
    if (!panel.current?.contains(document.activeElement) || !trigger.current) return;
    const bounds = trigger.current.getBoundingClientRect();
    if (bounds.bottom > 0 && bounds.top < window.innerHeight)
      panel.current.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [check]);

  async function run() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setCheck({ state: 'checking' });
    try {
      const raw = await api.get<unknown>(`/servers/${server.id}/world-version`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const result = worldVersionSchema.safeParse(raw);
      const target = minecraftReleaseSchema.safeParse(VERSION);
      if (
        !result.success ||
        result.data.serverId !== server.id ||
        result.data.targetVersion !== (target.success ? target.data : null)
      ) {
        setCheck({
          state: 'error',
          message: 'Could not verify this result. Refresh the server and check again.',
        });
      } else {
        setCheck({ state: 'done', report: result.data });
      }
    } catch (error) {
      if (!controller.signal.aborted) setCheck({ state: 'error', message: problem(error) });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function close() {
    active.current?.abort();
    active.current = null;
    setCheck({ state: 'idle' });
    trigger.current?.focus();
  }

  const pending = check.state === 'checking';
  return (
    <div
      ref={panel}
      className="flex min-w-0 flex-col gap-2 text-subhead text-label-secondary wrap-anywhere"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          ref={trigger}
          type="button"
          variant="outline"
          className={action}
          aria-describedby={check.state === 'idle' ? hint : undefined}
          isLoading={pending}
          onClick={() => void run()}
        >
          Check saved version
        </Button>
        {check.state === 'idle' ? (
          <p id={hint} className="max-w-prose">
            Compare the primary world’s last saved Minecraft version with the configured game.
          </p>
        ) : (
          <Button type="button" variant="ghost" className={action} onClick={close}>
            {pending ? 'Cancel version check' : 'Hide version'}
          </Button>
        )}
      </div>
      <div
        role="status"
        aria-atomic="true"
        className="flex max-w-prose flex-col gap-1 empty:sr-only"
      >
        {pending ? 'Checking the primary world…' : null}
        {check.state === 'done' ? (
          <Report report={check.report} reviewVersion={reviewVersion} />
        ) : null}
        {check.state === 'error' ? <p className="text-label">{check.message}</p> : null}
      </div>
    </div>
  );
}
