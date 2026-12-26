import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { LIMITS, type Server, type ServerAllocation } from '@platter/shared';
import { BedrockConnection } from '@/components/network/bedrock-connection';
import { isPrivatePort } from '@/components/network/port-guidance';
import { describeReachability } from '@/components/network/reachability-check';
import { ErrorState } from '@/components/common/error-state';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  useChangeAllocationPort,
  useMediaQuery,
  useReachabilityCheck,
  useServerAllocations,
} from '@/hooks';
import { AdvancedHint } from '@/components/common/advanced-disclosure';
import { useAdvancedMode } from '@/lib/advanced-mode';
import { ApiError, errorMessage } from '@/lib/api-client.js';
import { cn } from '@/lib/utils';

/**
 * Every port this server publishes, what it is for, and whether it answers.
 *
 * Port numbers are the part of self-hosting people are most nervous about, so each row says
 * what the port is *for* in words rather than leaving `rcon` to be looked up. Reachability is
 * per-row and on demand — the probe opens a real socket and waits up to two seconds, so
 * checking three ports on every page load would make the screen feel broken.
 *
 * Under 768px the table becomes cards, rendered instead of the table rather than alongside it,
 * so a screen reader is not read the same data twice.
 */

interface PortPurpose {
  label: string;
  hint: string;
}

/** The port names Platter's blueprints actually declare. Anything else falls back to its name. */
const PURPOSE: Record<string, PortPurpose> = {
  game: {
    label: 'Game',
    hint: 'The port players use to join.',
  },
  signal: {
    label: 'Bedrock connection',
    hint: 'Players connect over TCP before gameplay moves to UDP on the same number.',
  },
  api: {
    label: 'Server API',
    hint: 'Uses the game port number over TCP for server management.',
  },
  messaging: {
    label: 'Reliable messaging',
    hint: 'Player connections also need this separate TCP port.',
  },
  restapi: {
    label: 'REST API',
    hint: 'Administration on the server host. Keep this port private.',
  },
  direct: {
    label: 'Direct connection',
    hint: 'Project Zomboid also uses this UDP port for direct connections.',
  },
  crossplay: {
    label: 'Crossplay',
    hint: 'Connections from other platforms.',
  },
  app: {
    label: 'Companion app',
    hint: 'Connects paired Rust+ mobile devices.',
  },
  caves: {
    label: 'Caves',
    hint: 'Connections to the caves shard.',
  },
  rcon: {
    label: 'RCON',
    hint: 'Remote administration. Keep this port private.',
  },
  query: {
    label: 'Query',
    hint: 'Server-list information such as player counts.',
  },
  voice: {
    label: 'Voice',
    hint: 'Proximity voice chat, if a mod on this server provides it.',
  },
  map: {
    label: 'Map',
    hint: 'A web map served by a mod, opened in a browser rather than the game.',
  },
};

function purposeFor(name: string): PortPurpose {
  return Object.hasOwn(PURPOSE, name)
    ? PURPOSE[name]!
    : { label: name, hint: 'Declared by this server’s blueprint.' };
}

// ---------------------------------------------------------------------------------------

/**
 * Tint and border carry the verdict; the label stays readable.
 *
 * Status-coloured text on a status-coloured tint measured 3.1–3.5:1 at 12px across these
 * four — the tint darkens the background and the coloured text was never far from it to
 * begin with. The surface says which way the answer went; the sentence says what it is.
 */
const TONE_PILL = {
  success: 'border-success/25 bg-success-subtle text-label',
  warning: 'border-warning/25 bg-warning-subtle text-label',
  danger: 'border-danger/25 bg-danger-subtle text-label',
  neutral: 'border-pill-border bg-pill text-label-secondary',
} as const;

/**
 * The per-row probe.
 *
 * Its own component so each row can hold its own query without a hook running in a loop, and
 * so an untested row says "not checked" rather than implying anything about the port.
 */
function ReachabilityCell({
  serverId,
  allocation,
}: {
  serverId: string;
  allocation: ServerAllocation;
}) {
  const query = useReachabilityCheck(serverId, allocation.name);
  const verdict =
    query.data?.port === allocation.hostPort && query.data.protocol === allocation.protocol
      ? describeReachability(query.data)
      : null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {verdict ? (
        <span
          className={cn(
            'inline-flex items-center rounded-pill border px-2 py-0.5 text-caption font-medium',
            TONE_PILL[verdict.tone],
          )}
          title={verdict.body}
        >
          {verdict.headline}
        </span>
      ) : query.isError ? (
        <span
          className={cn(
            'inline-flex items-center rounded-pill border px-2 py-0.5 text-caption font-medium',
            TONE_PILL.danger,
          )}
        >
          Check failed
        </span>
      ) : (
        <span className="text-caption text-label-tertiary">Not checked</span>
      )}

      <Button
        aria-label={`Check whether the ${purposeFor(allocation.name).label.toLowerCase()} port answers`}
        className="h-11 rounded-button px-3 text-caption font-medium"
        isLoading={query.isFetching}
        onClick={() => void query.refetch()}
        size="sm"
        variant="ghost"
      >
        {verdict ? 'Re-check' : 'Check'}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------

type PortServer = Pick<Server, 'id' | 'status' | 'blueprintKey' | 'permissions'> &
  Partial<Pick<Server, 'variables' | 'settingsRevision'>>;

export interface PortTableProps {
  server: PortServer;
  className?: string;
}

export function PortTable({ server, className }: PortTableProps) {
  const satisfactory = server.blueprintKey === 'satisfactory';
  const bedrock = server.blueprintKey === 'minecraft-bedrock';
  const isStopped = ['offline', 'provisioning', 'install_failed', 'crashed'].includes(
    server.status,
  );
  const canChange =
    server.permissions.includes('settings.write') &&
    server.status !== 'deleting' &&
    server.status !== 'suspended' &&
    (!(satisfactory || bedrock) || isStopped);
  return (
    <PortRows
      canChange={canChange}
      className={className}
      key={server.id + ':' + canChange}
      satisfactory={satisfactory}
      bedrock={bedrock ? server : null}
      serverId={server.id}
    />
  );
}

function PortRows({
  serverId,
  className,
  canChange,
  satisfactory,
  bedrock,
}: {
  serverId: string;
  className: string | undefined;
  canChange: boolean;
  satisfactory: boolean;
  bedrock: PortServer | null;
}) {
  const query = useServerAllocations(serverId);
  const { advanced } = useAdvancedMode();
  const isWide = useMediaQuery('(min-width: 768px)');
  const [editing, setEditing] = useState<ServerAllocation | null>(null);

  const origin = useRef<HTMLButtonElement>(null);
  const openPort = (allocation: ServerAllocation, trigger: HTMLButtonElement) => {
    origin.current = trigger;
    setEditing(allocation);
  };

  if (query.isPending) {
    return (
      <div className={cn('flex flex-col gap-3', className)}>
        <span className="sr-only" role="status">
          Loading port allocations.
        </span>
        {[0, 1].map((index) => (
          <Skeleton className="h-16 rounded-md" key={index} />
        ))}
      </div>
    );
  }

  if (query.isError) {
    return (
      <ErrorState
        className={className}
        error={query.error}
        isRetrying={query.isFetching}
        onRetry={() => void query.refetch()}
        title="Could not read the port allocations"
        variant="inline"
      />
    );
  }

  const all = query.data.data;

  // Satisfactory players need both transports and a separate messaging port.
  const game = satisfactory || bedrock ? all.find((row) => row.name === 'game') : undefined;
  const api = satisfactory ? all.find((row) => row.name === 'api') : undefined;
  const split = game && api && game.hostPort !== api.hostPort;
  const companion = bedrock ? all.find((row) => row.name === 'signal') : api;
  const paired =
    editing?.name === 'game'
      ? companion
      : companion && editing?.name === companion.name
        ? game
        : undefined;
  const notable = all.filter(
    (allocation) => allocation.primary || allocation.hostPort !== allocation.containerPort,
  );
  const allocations = satisfactory || bedrock || advanced || notable.length === 0 ? all : notable;
  const hiddenCount = all.length - allocations.length;

  if (allocations.length === 0) {
    return (
      <p className={cn('text-subhead text-label-tertiary', className)}>
        No ports are allocated yet. One is assigned when the container is created.
      </p>
    );
  }

  return (
    <div className={cn('flex flex-col gap-4', className)}>
      {bedrock ? (
        <BedrockConnection server={bedrock} allocations={all} canChange={canChange} />
      ) : null}
      {satisfactory && (!game || !api) ? (
        <Alert variant="warning">
          <AlertTitle>Missing game or API port</AlertTitle>
          <AlertDescription>
            Ask a node administrator to check the server's port assignments before starting it.
          </AlertDescription>
        </Alert>
      ) : split ? (
        <Alert variant="warning">
          <AlertTitle>Game and Server API need the same port number</AlertTitle>
          <AlertDescription>
            {canChange
              ? `Use ${game.hostPort} for both to keep the game address, or choose a new number. Platter checks both UDP and TCP.`
              : 'Ask an operator to stop the server and set both ports to one number before the next start.'}
          </AlertDescription>
        </Alert>
      ) : satisfactory ? (
        <p className="max-w-prose text-subhead text-label-secondary">
          Game and Server API use the same number over UDP and TCP. Stop the server before changing
          ports.
        </p>
      ) : null}
      {isWide ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-subhead" scope="col">
                Purpose
              </TableHead>
              <TableHead className="text-subhead" scope="col">
                Port
              </TableHead>
              <TableHead className="text-subhead" scope="col">
                Protocol
              </TableHead>
              <TableHead className="text-subhead" scope="col">
                Reachable
              </TableHead>
              {canChange ? (
                <TableHead className="text-subhead" scope="col">
                  <span className="sr-only">Change</span>
                </TableHead>
              ) : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {allocations.map((allocation) => {
              const purpose = purposeFor(allocation.name);
              return (
                <TableRow key={allocation.name}>
                  <TableCell className="whitespace-normal py-3 align-top">
                    <span className="flex flex-col gap-0.5">
                      <span className="text-subhead font-medium text-label">
                        {purpose.label}
                        {allocation.primary ? (
                          <span className="ms-2 rounded-pill border border-pill-border bg-pill px-2 py-0.5 text-caption-2 font-medium text-label-secondary">
                            Primary
                          </span>
                        ) : null}
                      </span>
                      <span className="max-w-xs text-caption text-label-tertiary">
                        {purpose.hint}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell className="py-3 align-top">
                    <code className="tabular font-mono text-subhead text-label">
                      {allocation.hostPort}
                    </code>
                    {allocation.containerPort !== allocation.hostPort ? (
                      <span className="block text-caption text-label-tertiary">
                        inside the container: {allocation.containerPort}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="py-3 align-top text-subhead uppercase text-label-secondary">
                    {allocation.protocol}
                  </TableCell>
                  <TableCell className="whitespace-normal py-3 align-top">
                    <ReachabilityCell allocation={allocation} serverId={serverId} />
                  </TableCell>
                  {canChange ? (
                    <TableCell className="py-3 text-end align-top">
                      <Button
                        aria-label={`Change port for ${purpose.label}`}
                        className="h-11 rounded-button px-4 text-subhead font-medium"
                        disabled={satisfactory && (!game || !api)}
                        onClick={(event) => openPort(allocation, event.currentTarget)}
                        variant="ghost"
                      >
                        Change
                      </Button>
                    </TableCell>
                  ) : null}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : (
        <ul className="flex flex-col gap-3">
          {allocations.map((allocation) => {
            const purpose = purposeFor(allocation.name);
            return (
              <li
                className="flex flex-col gap-3 rounded-md border border-separator-strong bg-surface p-4"
                key={allocation.name}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 basis-36 [overflow-wrap:anywhere]">
                    <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 font-sans text-subhead font-semibold text-label">
                      {purpose.label}
                      {allocation.primary ? (
                        <span className="rounded-pill border border-pill-border bg-pill px-2 py-0.5 text-caption-2 font-medium text-label-secondary">
                          Primary
                        </span>
                      ) : null}
                    </h3>
                    <p className="mt-0.5 text-caption text-label-tertiary">{purpose.hint}</p>
                  </div>
                  <code className="tabular shrink-0 font-mono text-body text-label">
                    {allocation.hostPort}
                    <span className="text-caption text-label-tertiary">/{allocation.protocol}</span>
                  </code>
                </div>

                <ReachabilityCell allocation={allocation} serverId={serverId} />

                {canChange ? (
                  <Button
                    aria-label={`Change port for ${purpose.label}`}
                    className="min-h-11 h-auto w-full whitespace-normal rounded-button text-subhead font-medium"
                    disabled={satisfactory && (!game || !api)}
                    onClick={(event) => openPort(allocation, event.currentTarget)}
                    variant="outline"
                  >
                    Change port
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {hiddenCount > 0 ? (
        <AdvancedHint
          hidden={`${hiddenCount} additional ${hiddenCount === 1 ? 'port is' : 'ports are'} hidden. Check your game’s networking guide before sharing additional ports.`}
        />
      ) : null}

      <ChangePortDialog
        allocation={editing}
        finalFocusEl={() => origin.current}
        paired={paired}
        onClose={() => setEditing(null)}
        serverId={serverId}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------

function ChangePortDialog({
  serverId,
  allocation,
  paired,
  finalFocusEl,
  onClose,
}: {
  serverId: string;
  allocation: ServerAllocation | null;
  paired: ServerAllocation | undefined;
  onClose: () => void;
  finalFocusEl: () => HTMLElement | null;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      initialFocusEl={() => input.current}
      finalFocusEl={finalFocusEl}
      onOpenChange={(details) => {
        if (!details.open) onClose();
      }}
      open={allocation !== null}
    >
      {/* Scroll title, form and actions together. At large text sizes a
          sticky header and footer would leave no height for the input. */}
      <DialogContent className="overflow-y-auto overscroll-contain wrap-anywhere [--space:min(1.5rem,6vw)]">
        {/*
          Keyed on the allocation, and only mounted while the dialog is open: the draft port,
          the touched flag and the mutation all reset by unmounting rather than by an effect
          that would have to know which of them to clear.
        */}
        {allocation ? (
          <ChangePortForm
            input={input}
            allocation={allocation}
            paired={paired}
            key={allocation.name}
            serverId={serverId}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ChangePortForm({
  input,
  serverId,
  allocation,
  paired,
}: {
  serverId: string;
  allocation: ServerAllocation;
  input: RefObject<HTMLInputElement | null>;
  paired: ServerAllocation | undefined;
}) {
  const change = useChangeAllocationPort(serverId);
  const submitting = useRef(false);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (change.isSuccess) close.current?.focus();
    else if (change.isError) input.current?.focus();
  }, [change.isSuccess, change.isError, input]);
  const bedrock = paired?.name === 'signal' || allocation.name === 'signal';
  const gamePort = paired?.name === 'game' ? paired.hostPort : allocation.hostPort;
  const [value, setValue] = useState(String(gamePort));
  const [touched, setTouched] = useState(false);
  const helpId = useId();

  const parsed = Number(value);
  const localError =
    value.trim() === ''
      ? 'Enter a port number.'
      : !Number.isInteger(parsed)
        ? 'Ports are whole numbers.'
        : parsed < LIMITS.minPort || parsed > LIMITS.maxPort
          ? `Choose a port between ${LIMITS.minPort} and ${LIMITS.maxPort}. Anything below ${LIMITS.minPort} needs root on the host.`
          : null;

  const serverError =
    change.error instanceof ApiError
      ? (change.error.fieldErrors.hostPort ?? errorMessage(change.error))
      : change.isError
        ? errorMessage(change.error)
        : null;

  const shownError = touched && localError ? localError : serverError;
  const unchanged = parsed === allocation.hostPort && (!paired || paired.hostPort === parsed);

  return (
    <>
      <DialogHeader>
        <DialogTitle className="font-sans text-title-3 font-semibold">
          {paired
            ? bedrock
              ? 'Change Bedrock ports'
              : 'Change game and API ports'
            : `Change port for ${purposeFor(allocation.name).label}`}
        </DialogTitle>
        <DialogDescription>
          {paired
            ? bedrock
              ? `Players use ${gamePort} over TCP and UDP. Saving changes both to the number below.`
              : `Game uses ${gamePort} UDP. Server API uses ${allocation.name === 'api' ? allocation.hostPort : paired.hostPort} TCP. Saving sets both to the number below.`
            : 'Platter checks for port conflicts on this node.'}
        </DialogDescription>
      </DialogHeader>

      <div className="shrink-0 px-(--space) pb-(--space)" data-slot="dialog-body">
        {change.isSuccess ? (
          /* Monochrome: this reports what happened, not the state of anything. Status
               colour is reserved for status. */
          <Alert variant="info">
            <AlertTitle className="font-sans">
              {change.data.pairedAllocation
                ? bedrock
                  ? 'TCP and UDP changed to '
                  : 'Game and API ports changed to '
                : 'Port changed to '}
              {change.data.allocation.hostPort}
            </AlertTitle>
            <AlertDescription>
              {change.data.requiresRestart
                ? 'Restart the server to apply the new port.'
                : 'It takes effect the next time this server starts.'}
            </AlertDescription>
          </Alert>
        ) : (
          <form
            className="flex flex-col gap-4"
            id="change-port-form"
            onSubmit={(event) => {
              event.preventDefault();
              setTouched(true);
              if (localError !== null || unchanged || change.isPending || submitting.current)
                return;
              submitting.current = true;
              change.mutate(
                { portName: allocation.name, hostPort: parsed },
                {
                  onSettled: () => {
                    submitting.current = false;
                  },
                },
              );
            }}
          >
            <Field invalid={shownError !== null}>
              <FieldLabel>New port</FieldLabel>
              <Input
                ref={input}
                aria-describedby={helpId}
                className="h-11"
                disabled={change.isPending}
                inputMode="numeric"
                max={LIMITS.maxPort}
                min={LIMITS.minPort}
                name="hostPort"
                onBlur={() => setTouched(true)}
                onChange={(event) => setValue(event.target.value)}
                type="number"
                value={value}
              />
              {shownError ? (
                <FieldError>{shownError}</FieldError>
              ) : (
                <FieldDescription>
                  Between {LIMITS.minPort} and {LIMITS.maxPort}.
                </FieldDescription>
              )}
            </Field>

            <p className="text-caption text-label-tertiary" id={helpId}>
              {isPrivatePort(allocation) || (paired && isPrivatePort(paired))
                ? 'Keep this service private. Never forward this port to the internet.'
                : paired
                  ? bedrock
                    ? 'If you use port forwarding, change both TCP and UDP to the new number. Share it with players.'
                    : 'If you use port forwarding, update both UDP and TCP. Keep messaging on its own TCP port.'
                  : allocation.name === 'messaging'
                    ? 'Choose a different number from the game port. Update any TCP forwarding rule for messaging.'
                    : allocation.primary && allocation.name === 'game'
                      ? 'Share the new address with players. Update any existing forwarding rule for this port.'
                      : purposeFor(allocation.name).hint}
            </p>
          </form>
        )}
      </div>

      <DialogFooter>
        <DialogClose asChild>
          <Button
            ref={close}
            className="h-auto min-h-11 max-w-full rounded-button px-4 py-2 text-subhead font-medium whitespace-normal"
            variant="outline"
          >
            {change.isSuccess ? 'Done' : 'Cancel'}
          </Button>
        </DialogClose>
        {change.isSuccess ? null : (
          <div className="flex min-w-0 flex-col items-stretch gap-1 sm:items-end">
            <Button
              {...(unchanged ? { 'aria-describedby': `${helpId}-same` } : {})}
              className="h-auto min-h-11 max-w-full rounded-button px-4 py-2 text-subhead font-medium whitespace-normal"
              disabled={unchanged || change.isPending}
              form="change-port-form"
              isLoading={change.isPending}
              type="submit"
            >
              {paired ? 'Change both' : 'Change port'}
            </Button>
            {unchanged ? (
              <span className="text-caption text-label-tertiary" id={`${helpId}-same`}>
                Enter a different port.
              </span>
            ) : null}
          </div>
        )}
      </DialogFooter>
    </>
  );
}
