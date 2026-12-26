import { formatCount } from '@platter/shared';
import { ErrorState } from '@/components/common/error-state';
import { PageBody } from '@/components/layout/page-header';
import { AccessLists } from '@/components/players/access-lists';
import { PlayerList } from '@/components/players/player-list';
import {
  ROSTER_UNAVAILABLE_FIX,
  ROSTER_UNAVAILABLE_TITLE,
  blockedReasonFor,
  rosterDetailFor,
} from '@/components/players/player-actions';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { usePlayerRoster, type PlayerRoster } from '@/hooks/use-players.js';
import { SECTION_HEADING, useServerScope } from '@/pages/server/ServerLayout';

/**
 * Players: who is on the server now, who has ever been, and who is allowed to be.
 *
 * The state this screen has to get right is not the happy one. A Minecraft server with RCON
 * switched off, or one that is simply stopped, is the common case — not a failure — and the
 * API is built for that: the roster comes back `200` with an `unavailable` code and whatever
 * history Platter recorded from the console. So an unreachable server reads here as an
 * explained state with a way forward, never as an error page, and the history stays visible
 * underneath it.
 *
 * No `PageHeader`: this is a child of `ServerLayout`, which owns the server's name, status
 * and tabs, and supplies both to this screen through `useServerScope`.
 */

export function PlayersPage() {
  const { server } = useServerScope();
  if (!server.permissions.includes('players.read')) {
    return (
      <PageBody>
        <p role="status">Ask the server owner for access to player records.</p>
      </PageBody>
    );
  }
  return <PlayerRosterView key={server.id} />;
}

function commandBlock(data: PlayerRoster | undefined, canModerate: boolean, running: boolean) {
  if (!canModerate)
    return {
      title: 'You have read-only access',
      reason: 'You need console write access to manage players.',
    };
  if (!data)
    return { title: 'Checking player controls', reason: 'Waiting for the server to respond.' };
  // Query reads names but cannot issue commands. Older responses did not tell
  // us whether the RCON transport worked even when its list was unreadable.
  if (
    running &&
    data.source === 'query' &&
    data.actionsUnavailable === undefined &&
    !data.unavailable
  )
    return {
      title: 'RCON status unknown',
      reason:
        'This panel did not report whether RCON is available. Refresh after updating the panel.',
    };
  const code = !running
    ? 'offline'
    : data.source === 'query'
      ? (data.actionsUnavailable ?? data.unavailable)
      : data.unavailable;
  if (code === null) return null;
  return { title: ROSTER_UNAVAILABLE_TITLE[code], reason: blockedReasonFor(code) };
}

function PlayerRosterView() {
  const { server, status } = useServerScope();
  const serverId = server.id;
  const serverName = server.name;
  const isRunning = status === 'running';

  // Polling only while it is running: a stopped server's roster cannot change, and a
  // request every ten seconds that always returns the same answer is just noise.
  const roster = usePlayerRoster(serverId, {
    running: isRunning,
    refetchInterval: isRunning ? 10_000 : false,
  });

  if (roster.isError) {
    return (
      <PageBody>
        <ErrorState
          error={roster.error}
          onRetry={() => void roster.refetch()}
          title="Could not load the player list"
        />
      </PageBody>
    );
  }

  const data = roster.data;
  const canModerate = server.permissions.includes('console.write');
  const players = data?.players ?? [];
  const onlineCount = data?.onlineCount ?? 0;

  if (server.blueprintKey !== 'minecraft-java') {
    const sightingsOnly = server.blueprintKey === 'valheim';
    return (
      <PageBody>
        <section aria-labelledby="players-observed" className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <h2 className={SECTION_HEADING} id="players-observed">
              Seen in server logs
            </h2>
            <p className="max-w-prose text-subhead text-label-secondary">
              {sightingsOnly
                ? 'Valheim records character sightings. It does not report when each character leaves, so online counts and playtime are unavailable.'
                : 'Platter estimates sessions from join and leave messages. Shared names and missed messages can affect these estimates.'}
            </p>
            {!sightingsOnly && data && isRunning ? (
              <p className="text-subhead text-label-secondary tabular" role="status">
                Observed online · {onlineCount}
              </p>
            ) : null}
          </div>
          <PlayerList
            serverId={serverId}
            serverName={serverName}
            players={players}
            scope="all"
            searchable
            isLoading={roster.isPending}
            canModerate={false}
            sightingsOnly={sightingsOnly}
            blockedReason={null}
            emptyTitle="No players recorded"
            emptyDescription="Names appear when Platter sees a player join in the server logs."
          />
        </section>
      </PageBody>
    );
  }

  const block = commandBlock(data, canModerate, isRunning);
  const blockedReason = block?.reason ?? null;
  const live = data && isRunning && data.source !== 'logs' ? data.source : null;
  const listed = players.filter((p) => p.online).length;
  const partial = live && (data?.namesComplete === false || listed !== onlineCount);
  const unavailable = !data || live ? null : isRunning ? data.unavailable : 'offline';
  const upstreamDetail = rosterDetailFor(unavailable, data?.unavailableMessage);
  const occupancy = data?.maxPlayers
    ? `${onlineCount} of ${data.maxPlayers} slots in use`
    : formatCount(onlineCount, 'player online', 'players online');
  const statusText = !data
    ? 'Checking who is on…'
    : !live
      ? isRunning
        ? `Estimated from logs · ${onlineCount} online`
        : 'Live count unavailable'
      : `${live === 'query' ? 'Query' : 'RCON'} · ${occupancy}`;

  return (
    <PageBody>
      <div className="flex flex-col gap-12 lg:gap-16">
        {/* ------------------------------------------------------------- Online right now */}
        <section aria-labelledby="players-online" className="flex flex-col gap-5">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 className={SECTION_HEADING} id="players-online">
              Online now
            </h2>
            <p
              aria-live="polite"
              className="text-subhead text-label-secondary tabular"
              role="status"
            >
              {statusText}
            </p>
          </div>

          {partial && listed > 0 ? (
            <p className="max-w-prose text-subhead text-label-secondary">
              The server reported a count without a complete list. Some names may be missing or out
              of date.
            </p>
          ) : null}
          {live === 'query' && canModerate && block ? (
            <Alert variant="warning">
              <AlertTitle className="font-sans">Player commands unavailable</AlertTitle>
              <AlertDescription>{block.reason}</AlertDescription>
            </Alert>
          ) : null}

          {unavailable ? (
            <Alert variant={unavailable === 'offline' ? 'info' : 'warning'}>
              <AlertTitle className="font-sans">{ROSTER_UNAVAILABLE_TITLE[unavailable]}</AlertTitle>
              <AlertDescription>
                <p>{ROSTER_UNAVAILABLE_FIX[unavailable]}</p>
                {upstreamDetail ? (
                  <p className="font-mono text-caption text-label-tertiary">{upstreamDetail}</p>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          <PlayerList
            blockedReason={blockedReason}
            canModerate={canModerate}
            estimatedOnline={!live || !!partial}
            emptyTitle={
              !live
                ? 'Player list unavailable'
                : onlineCount > 0
                  ? 'Player names unavailable'
                  : 'Nobody is playing'
            }
            emptyDescription={
              !live
                ? 'Platter cannot read the live player list right now.'
                : onlineCount > 0
                  ? 'The server reported players without their names.'
                  : 'Share the connect address shown above to invite players.'
            }
            isLoading={roster.isPending}
            players={players}
            scope="online"
            serverId={serverId}
            serverName={serverName}
          />
        </section>

        {/* ------------------------------------------------------------------- Everyone */}
        <section aria-labelledby="players-all" className="flex flex-col gap-5">
          <div className="flex flex-col gap-1">
            <h2 className={SECTION_HEADING} id="players-all">
              Everyone who has played
            </h2>
            <p className="text-subhead text-label-secondary">
              Every name Platter has seen join, with how long they stayed. This survives the server
              being stopped.
            </p>
          </div>

          <PlayerList
            blockedReason={blockedReason}
            canModerate={canModerate}
            estimatedOnline={!live || !!partial}
            emptyDescription="Platter lists players here once the server reports their names."
            emptyTitle="No players recorded"
            isLoading={roster.isPending}
            players={players}
            scope="all"
            searchable
            serverId={serverId}
            serverName={serverName}
          />
        </section>

        {/* --------------------------------------------------------------- Access lists */}
        <section aria-labelledby="players-access" className="flex flex-col gap-5">
          <div className="flex flex-col gap-1">
            <h2 className={SECTION_HEADING} id="players-access">
              Who is allowed in
            </h2>
            <p className="text-subhead text-label-secondary">
              {canModerate
                ? 'Changes require RCON on a running server.'
                : 'You can see these lists. Ask the server owner for console write access to change them.'}
            </p>
          </div>

          <AccessLists
            blockedReason={blockedReason}
            blockedTitle={block?.title ?? null}
            isLoading={roster.isPending}
            players={players}
            serverId={serverId}
            serverName={serverName}
          />
        </section>
      </div>
    </PageBody>
  );
}
