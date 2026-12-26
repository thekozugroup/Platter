import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import {
  bedrockIssueMessages,
  type Blueprint,
  type Server,
  type ServerPermission,
  type ServerStatus,
} from '@platter/shared';
import { ArrowLeft } from 'pixelarticons/react/ArrowLeft.js';
import { connectAddress } from '@/components/common/connect-address';
import { CopyField } from '@/components/common/copy-field';
import { EmptyState } from '@/components/common/empty-state';
import { ErrorState } from '@/components/common/error-state';
import { GameIcon } from '@/components/common/game-icon';
import { SERVER_STATUS_HINTS, StatusPill } from '@/components/common/status-pill';
import { PageBody, PageHeader } from '@/components/layout/page-header';
import { PendingProposalsBadge } from '@/components/mods/proposal-review';
import { PowerControls } from '@/components/servers/power-controls';
import { blueprintSubtitle } from '@/components/servers/server-card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useBlueprint, useConsole, useMediaQuery, useServer, useServerAddress } from '@/hooks';
import type { UseConsoleResult } from '@/hooks/use-console.js';
import { ApiError } from '@/lib/api-client.js';
import { describeExitCode } from '@/lib/exit-code.js';

/**
 * The frame every per-server screen sits in.
 *
 * This is the only place in the app that opens a console socket. One socket per server, held
 * here and shared through context, so the status pill on the Files tab is as live as the one
 * on the Console tab, a tab change never drops a log line, and a person clicking between five
 * tabs does not leave five sockets behind for the API to reap.
 *
 * Two failures get their own screens rather than a generic error: a server that does not
 * exist, and one that exists but is not yours. Those mean different things and have different
 * next steps, and collapsing them into "something went wrong" is how support tickets start.
 */

export interface ServerScope {
  server: Server;
  /** `undefined` until the blueprint query resolves; every consumer must tolerate that. */
  blueprint: Blueprint | undefined;
  /** The one shared socket: lines, stats, connection state and the command channel. */
  console: UseConsoleResult;
  /** The socket's status when it has one, the server record's otherwise. */
  status: ServerStatus;
  /**
   * What a player types to join — the friendly hostname where one resolves, `host:port`
   * otherwise, `null` before a port is assigned. Never a bind address; see
   * `components/common/connect-address.ts`.
   */
  primaryAddress: string | null;
}

const ServerScopeContext = createContext<ServerScope | null>(null);

/** Throws rather than returning null: a screen outside this layout is a routing bug. */
export function useServerScope(): ServerScope {
  const scope = useContext(ServerScopeContext);
  if (!scope) {
    throw new Error('useServerScope must be used inside the server layout route.');
  }
  return scope;
}

// ---------------------------------------------------------------------------------------

interface TabSpec {
  value: string;
  label: string;
  /** Relative to `/servers/:serverId`. The console lives at the index route. */
  segment: string;
  /** Only offered when the blueprint says the game actually has this. */
  feature?: keyof Blueprint['features'];
  anyOf?: readonly ServerPermission[];
}

const TABS: readonly TabSpec[] = [
  { value: 'console', label: 'Console', segment: '', anyOf: ['console.read'] },
  { value: 'files', label: 'Files', segment: 'files', anyOf: ['files.read'] },
  {
    value: 'backups',
    label: 'Backups',
    segment: 'backups',
    anyOf: ['backups.read', 'backups.create'],
  },
  {
    value: 'schedules',
    label: 'Schedules',
    segment: 'schedules',
    anyOf: ['schedules.read', 'schedules.write'],
  },
  {
    value: 'players',
    label: 'Players',
    segment: 'players',
    feature: 'playerList',
    anyOf: ['players.read'],
  },
  { value: 'mods', label: 'Mods', segment: 'mods', feature: 'mods' },
  { value: 'monitoring', label: 'Monitoring', segment: 'monitoring' },
  { value: 'network', label: 'Network', segment: 'network' },
  { value: 'settings', label: 'Settings', segment: 'settings' },
];

function activeTabValue(pathname: string, serverId: string): string {
  const base = `/servers/${serverId}`;
  const rest = pathname.startsWith(base) ? pathname.slice(base.length).replace(/^\//, '') : '';
  const segment = rest.split('/')[0] ?? '';
  return TABS.find((tab) => tab.segment === segment)?.value ?? 'console';
}

// ---------------------------------------------------------------------------------------

export function ServerLayout() {
  const { serverId } = useParams<{ serverId: string }>();

  // Keying the scope on the id tears down and rebuilds the socket when someone navigates
  // straight from one server to another, which `useConsole` alone would not do cleanly.
  if (!serverId) return <UnknownServer />;
  return <ServerScopeProvider key={serverId} serverId={serverId} />;
}

function ServerScopeProvider({ serverId }: { serverId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const compact = useMediaQuery('(max-width: 639px)');
  const tabScroller = useRef<HTMLDivElement | null>(null);
  const activeValue = activeTabValue(location.pathname, serverId);

  /*
   * Keep the selected tab on screen. Nine tabs are ~790px wide, so on a phone five of them
   * sit outside the scroller — and deep-linking to Monitoring or Settings landed on a strip
   * scrolled to 0 with nothing selected in view, which reads as broken navigation rather
   * than as a cramped one.
   */
  useEffect(() => {
    const selected = tabScroller.current?.querySelector('[aria-selected="true"]');
    selected?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [activeValue]);

  const serverQuery = useServer(serverId);
  const server = serverQuery.data;
  const blueprintQuery = useBlueprint(server?.blueprintKey);
  // A viewer can read usage without receiving a single console line.
  const consoleState = useConsole(
    serverId,
    serverQuery.isSuccess && serverQuery.data.permissions.includes('console.read'),
    serverQuery.isSuccess && serverQuery.data.permissions.includes('server.view'),
  );
  // The Network tab issues the same query under the same key, so opening it is a cache hit
  // rather than a second request. It is worth one query here because the allocation on the
  // server record only carries the *bind* address — `0.0.0.0` — and this header sits next
  // to a copy button labelled "Connect address".
  const addressQuery = useServerAddress(serverId);

  const status: ServerStatus = consoleState.serverStatus ?? server?.status ?? 'offline';

  const scope = useMemo<ServerScope | null>(() => {
    if (!server) return null;
    const primary =
      server.allocations.find((allocation) => allocation.primary) ?? server.allocations[0];
    return {
      server: { ...server, status },
      blueprint: blueprintQuery.data,
      console: consoleState,
      status,
      primaryAddress:
        server.bedrockIssue || addressQuery.data?.bedrockIssue
          ? null
          : connectAddress(
              { connectString: addressQuery.data?.connectString ?? null },
              primary ? { host: primary.hostIp, port: primary.hostPort } : null,
            ),
    };
  }, [server, blueprintQuery.data, consoleState, status, addressQuery.data]);

  if (serverQuery.isPending) return <ServerSkeleton />;

  if (serverQuery.isError) {
    const error = serverQuery.error;
    if (error instanceof ApiError && error.code === 'not_found') return <UnknownServer />;
    if (error instanceof ApiError && error.code === 'forbidden') return <NoAccess />;
    return (
      <>
        <PageHeader title="Server" />
        <PageBody>
          <ErrorState error={error} onRetry={() => void serverQuery.refetch()} />
        </PageBody>
      </>
    );
  }

  if (!scope || !server) return <ServerSkeleton />;

  const tabs = TABS.filter(
    (tab) =>
      (!tab.anyOf || tab.anyOf.some((p) => server.permissions.includes(p))) &&
      (!tab.feature || !blueprintQuery.data || blueprintQuery.data.features[tab.feature]),
  );
  // The server card links to the index route. A viewer without console
  // access lands on live monitoring, with no restricted child mounted.
  if (!tabs.some((tab) => tab.value === activeValue)) {
    return <Navigate replace to={`/servers/${serverId}/monitoring`} />;
  }
  const blueprint = blueprintQuery.data;
  // The same helper the card one click away uses, so the header does not read
  // "Minecraft · Minecraft: Java Edition" beside a card that reads "Minecraft · Java Edition".
  const subtitle = blueprintSubtitle(server.blueprintKey, blueprint);

  return (
    <ServerScopeContext.Provider value={scope}>
      {/*
        The tabs and their panel are one Ark Tabs root spanning the header and the content
        region, so the tablist and the tabpanel are genuinely associated rather than two
        lookalike widgets. Navigation is the source of truth: `value` comes from the URL and
        `onValueChange` pushes a route, never the other way round.
      */}
      <Tabs
        activationMode="manual"
        className="min-h-0 flex-1 gap-0"
        onValueChange={({ value }) => {
          const target = tabs.find((tab) => tab.value === value);
          if (!target) return;
          void navigate(`/servers/${serverId}${target.segment ? `/${target.segment}` : ''}`);
        }}
        value={activeValue}
      >
        <PageHeader
          /* Dropped on a phone: the game mark two lines down already says which game this
             is, and on a 740px screen this header competes with the console for the fold. */
          {...(compact ? {} : { description: subtitle })}
          eyebrow={
            <Link
              className="hit-target -ms-1 inline-flex h-8 items-center gap-1.5 px-1 text-caption text-label-tertiary hover:text-label"
              to="/servers"
            >
              <ArrowLeft aria-hidden className="size-3.5" />
              All servers
            </Link>
          }
          title={server.name}
        >
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                <GameIcon
                  blueprintKey={server.blueprintKey}
                  glyph={blueprint?.icon.glyph}
                  hue={blueprint?.icon.hue}
                  monogram={blueprint?.icon.monogram}
                  name={server.name}
                  size="sm"
                />
                <StatusPill live size="md" status={status} />
                {/*
                  An agent can queue a mod for review from any tab, so the count belongs in the
                  frame rather than only on the Mods tab. It renders nothing when the queue is
                  empty, and is mounted only where mods exist so a Terraria server never issues
                  the query at all.
                */}
                {blueprint?.features.mods ? <PendingProposalsBadge serverId={server.id} /> : null}
                {scope.primaryAddress ? (
                  <CopyField
                    className="min-w-0 max-w-full"
                    label="Connect address"
                    value={scope.primaryAddress}
                    variant="inline"
                  />
                ) : server.bedrockIssue || addressQuery.data?.bedrockIssue ? (
                  <span className="text-caption text-label-secondary">
                    Player address pending setup
                  </span>
                ) : server.allocations.length === 0 ? (
                  <span className="text-caption text-label-tertiary">
                    No port assigned yet. One is allocated when the container is created.
                  </span>
                ) : (
                  // A port exists but only as a bind address until the address query lands.
                  // Showing that would mean printing `0.0.0.0`, so hold the space instead.
                  <Skeleton className="h-5 w-56 max-w-full rounded-xs" />
                )}
              </div>

              <PowerControls dense={compact} server={server} showKill />
            </div>

            <ServerBanner
              activeTab={activeValue}
              exitCode={consoleState.lastExitCode}
              server={server}
              status={status}
            />

            <div
              /* On a phone the nine tabs must scroll sideways; wrapping them into three
                 stacked rows pushes the actual page below the fold. `tab-scroller` fades
                 the overflowing edge so the hidden tabs are discoverable — without it a
                 360px screen shows four tabs and no hint that five more exist. */
              className="tab-scroller -mx-6 overflow-x-auto px-6 lg:mx-0 lg:px-0"
              ref={tabScroller}
            >
              <TabsList
                aria-label="Server sections"
                className="w-max min-w-full justify-start gap-x-1 border-b-0"
                variant="underline"
              >
                {tabs.map((tab) => (
                  <TabsTrigger
                    className="h-11 shrink-0 grow-0 rounded-sm px-3 text-subhead"
                    key={tab.value}
                    value={tab.value}
                  >
                    {tab.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
          </div>
        </PageHeader>

        {/*
          Only the open panel is rendered, and the router decides what goes in it.

          Mapping every tab to its own `TabsContent` looks harmless because the inactive ones
          render `null` — but the *element* still exists, and `TabsContent` carries `flex-1`
          inside this `flex flex-col` root. An empty panel therefore claims an equal share of
          the column instead of collapsing, and Ark leaves it visible (`data-state="closed"`
          without `hidden`). Worse, `lazyMount` means each panel is created the first time you
          open its tab and then kept, so the dead space *accumulates*: after clicking through
          to Network there were seven empty panels holding 2086px above the real content, and
          a 900px viewport showed nothing but white until you scrolled.
        */}
        <TabsContent className="min-h-0" key={activeValue} value={activeValue}>
          <Outlet />
        </TabsContent>
      </Tabs>
    </ServerScopeContext.Provider>
  );
}

// ---------------------------------------------------------------------------------------

/**
 * The one banner slot. Only ever shows the single most urgent thing — three stacked alerts
 * above the tabs would push the page itself off screen.
 */
function ServerBanner({
  activeTab,
  server,
  status,
  exitCode,
}: {
  server: Server;
  status: ServerStatus;
  activeTab: string;
  exitCode: number | null;
}) {
  if (status === 'deleting') {
    return (
      <Alert variant="warning">
        <AlertTitle className="font-sans">This server is being deleted</AlertTitle>
        <AlertDescription>
          Its container, volume and backups are on their way out. Nothing on these tabs will save
          while that finishes.
        </AlertDescription>
      </Alert>
    );
  }

  if (status === 'suspended') {
    return (
      <Alert variant="warning">
        <AlertTitle className="font-sans">Suspended by an administrator</AlertTitle>
        <AlertDescription>
          The files and backups are intact and readable, but it cannot start until an administrator
          lifts the suspension.
        </AlertDescription>
      </Alert>
    );
  }

  const onConsole = activeTab === 'console';
  const canReadConsole = server.permissions.includes('console.read');
  const canEdit = server.permissions.includes('server.update');
  if (server.bedrockIssue) {
    const network = ['udp', 'tcp', 'pair'].includes(server.bedrockIssue);
    const tab = network ? 'network' : 'settings';
    const needsPorts = network || server.bedrockIssue === 'address';
    return (
      <Alert variant="warning">
        <AlertTitle className="font-sans wrap-anywhere">
          Check Bedrock before the next start
        </AlertTitle>
        <AlertDescription className="wrap-anywhere">
          <p>{bedrockIssueMessages[server.bedrockIssue]}</p>
          {!canEdit || (needsPorts && !server.permissions.includes('settings.write')) ? (
            <p>Ask the server owner to finish setup.</p>
          ) : activeTab !== tab ? (
            <Link className={BANNER_LINK} to={`/servers/${server.id}/${tab}`}>
              {network ? 'Open Network' : 'Open Settings'}
            </Link>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (status === 'install_failed') {
    return (
      <Alert variant="destructive">
        <AlertTitle className="font-sans">The install script failed</AlertTitle>
        <AlertDescription>
          {server.name} did not finish installing.{' '}
          {canReadConsole ? 'Check the Console tab for the install output. ' : null}
          {canEdit
            ? 'Reinstall from Settings after fixing the cause.'
            : server.permissions.includes('power.start')
              ? 'Start the server to retry the install.'
              : 'Ask the server owner to retry the install.'}
        </AlertDescription>
      </Alert>
    );
  }

  if (status === 'crashed') {
    const code = exitCode ?? server.lastExitCode;
    const explained = describeExitCode(code);

    return (
      <Alert variant="destructive">
        <AlertTitle className="font-sans wrap-anywhere">Server crashed</AlertTitle>
        <AlertDescription className="text-label-secondary wrap-anywhere">
          <p>
            {code === null ? (
              'No exit code was recorded.'
            ) : (
              <>
                Exit code <code className="font-mono">{code}</code>.
              </>
            )}{' '}
            {explained?.summary} {explained?.fix}
          </p>
          {!canReadConsole ? (
            <p>Ask the server owner to check recent logs.</p>
          ) : onConsole ? (
            <p>Check recent logs for clues.</p>
          ) : null}
          <p className="flex flex-wrap gap-x-4">
            {canReadConsole && !onConsole ? (
              <Link className={BANNER_LINK} to={`/servers/${server.id}`}>
                Open Console to check logs
              </Link>
            ) : null}
            <Link className={BANNER_LINK} to={`/servers/${server.id}/settings`}>
              View settings
            </Link>
          </p>
        </AlertDescription>
      </Alert>
    );
  }

  return null;
}

const BANNER_LINK = 'inline-flex min-h-11 items-center font-medium underline underline-offset-2';

// ---------------------------------------------------------------------------------------

function ServerSkeleton() {
  return (
    <>
      <PageHeader title="Loading server">
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-4">
            <Skeleton className="size-7 rounded-xs" />
            <Skeleton className="h-7 w-28 rounded-pill" />
            <Skeleton className="h-7 w-48 rounded-sm" />
          </div>
          <div className="flex gap-2">
            {[0, 1, 2, 3, 4].map((index) => (
              <Skeleton className="h-11 w-24 rounded-sm" key={index} />
            ))}
          </div>
        </div>
      </PageHeader>
      <PageBody>
        <Skeleton className="h-64 rounded-md" />
        <span className="sr-only" role="status">
          Loading this server.
        </span>
      </PageBody>
    </>
  );
}

function UnknownServer() {
  return (
    <>
      <PageHeader title="No such server" />
      <PageBody>
        <EmptyState
          action={{ label: 'Back to your servers', to: '/servers' }}
          description={
            <>
              Nothing on this Platter has that id. It was probably deleted — deleting a server
              removes its container, its volume and its backups, and the link stops resolving
              straight away. If you followed a bookmark, it is out of date.
            </>
          }
          secondaryAction={{ label: 'Create a server', to: '/servers/new' }}
          title="That server isn’t here"
        />
      </PageBody>
    </>
  );
}

function NoAccess() {
  return (
    <>
      <PageHeader title="Not your server" />
      <PageBody>
        <EmptyState
          action={{ label: 'Back to your servers', to: '/servers' }}
          description={
            <>
              This server exists, but your account is neither its owner nor a subuser on it. Access
              is granted per server: ask its owner to add you under Settings → People, and they can
              choose exactly what you are allowed to do.
            </>
          }
          title="You do not have access to this server"
        />
      </PageBody>
    </>
  );
}

// ---------------------------------------------------------------------------------------

/**
 * Shared page-level furniture for the tabs below this layout, kept here so nine screens do
 * not each invent their own section heading size.
 *
 * `SECTION_HEADING` is the `<h2>` that opens a block on a tab — "Right now", "Files",
 * "Schedules". It stays in the pixel display face: the two faces divide by *role*, not by
 * screen, and a tab whose section headings are 20px sans while the next tab's are 24px pixel
 * makes the two read as different products. Card and dialog titles are a different role and
 * are correctly sans at 20px — see the `SECTION_TITLE` constants next to them.
 */
export const SECTION_HEADING = 'text-title-2 text-label';
export const ACTION_BUTTON = 'h-11 rounded-button px-5 text-subhead font-medium';

/** A disabled control always says why, and the reason is reachable from the control. */
export function DisabledHint({ children, id }: { children: React.ReactNode; id: string }) {
  return (
    <span className="text-caption text-label-tertiary" id={id}>
      {children}
    </span>
  );
}

/** The one-line explanation of a status, so every tab phrases it identically. */
export function statusHint(status: ServerStatus): string {
  return SERVER_STATUS_HINTS[status];
}
