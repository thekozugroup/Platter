import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ALLOWED_POWER_ACTIONS,
  bedrockIssueMessages,
  POWER_ACTION_PERMISSION,
  isTransitional,
  type PowerAction,
  type Server,
  type ServerStatus,
  type ServerSummary,
} from '@platter/shared';
import { Close } from 'pixelarticons/react/Close.js';
import { Play } from 'pixelarticons/react/Play.js';
import { Power } from 'pixelarticons/react/Power.js';
import { Reload } from 'pixelarticons/react/Reload.js';
import {
  SERVER_STATUS_HINTS,
  SERVER_STATUS_LABELS,
  StatusPill,
} from '@/components/common/status-pill';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { toast } from '@/components/ui/toast';
import { api, ApiError, errorMessage } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';
import { cn } from '@/lib/utils';

/**
 * Start / stop / restart / kill.
 *
 * What is legal comes from `ALLOWED_POWER_ACTIONS` in `@platter/shared` — the same table the
 * API enforces — rather than a second copy of the rules that can drift from it. So a button is
 * never offered for a transition the API would refuse, and adding a status to the shared table
 * lights it up here for free.
 *
 * Three rules this component exists to keep:
 *
 * - **No fake optimism.** Pressing Start does not paint the server green. The API answers with
 *   the real `starting`, and that is what shows until the next poll says otherwise.
 * - **A disabled button always says why**, on hover *and* on keyboard focus.
 * - **Kill confirms.** It is SIGKILL: the world is not saved, and a Minecraft world killed
 *   mid-chunk-write can come back corrupt.
 */

type IconComponent = (props: React.SVGProps<SVGSVGElement>) => React.JSX.Element;

interface ActionSpec {
  action: PowerAction;
  label: string;
  icon: IconComponent;
  /** Present tense used while the request is in flight and in the toast. */
  pending: string;
}

const ACTIONS: readonly ActionSpec[] = [
  { action: 'start', label: 'Start', icon: Play, pending: 'Starting' },
  { action: 'stop', label: 'Stop', icon: Power, pending: 'Stopping' },
  { action: 'restart', label: 'Restart', icon: Reload, pending: 'Restarting' },
  { action: 'kill', label: 'Kill', icon: Close, pending: 'Killing' },
];

/**
 * Why an action is not available right now, in the operator's own terms.
 *
 * Returns `null` when the action is legal. Every branch names the real mechanic — the status,
 * the process, the install — rather than "unavailable".
 */
export function powerBlockedReason(
  status: ServerStatus,
  action: PowerAction,
  canStart = true,
): string | null {
  if (ALLOWED_POWER_ACTIONS[status].includes(action)) return null;

  if (status === 'suspended') {
    return 'An administrator suspended this server. Only an administrator can bring it back.';
  }
  if (status === 'install_failed') {
    // Start *is* the retry — the shared table allows it, and install is idempotent — so this
    // branch is only ever reached by stop/restart/kill, none of which have a process to act on.
    return canStart
      ? 'The install did not finish, so nothing is running. Start it to try the install again.'
      : 'The install did not finish. Ask the server owner to retry it.';
  }
  if (status === 'deleting') {
    return 'This server is being deleted. Its container and volume are being removed.';
  }
  if (status === 'provisioning') {
    return 'The server has not been installed yet. There is no running process.';
  }

  switch (action) {
    case 'start':
      return status === 'installing'
        ? 'Installing. The server starts automatically when the install completes.'
        : `Already ${SERVER_STATUS_LABELS[status].toLowerCase()}.`;
    case 'stop':
      return 'No running process to stop.';
    case 'restart':
      return status === 'offline' || status === 'crashed'
        ? canStart
          ? 'Restart needs a running server. Start it instead.'
          : 'Restart needs a running server. Ask the server owner to start it.'
        : `Not while it is ${SERVER_STATUS_LABELS[status].toLowerCase()}. Wait for it to settle.`;
    case 'kill':
      return 'No running process to kill.';
    default:
      return SERVER_STATUS_HINTS[status];
  }
}

/**
 * A blocked action.
 *
 * The visible `<Button>` is genuinely `disabled` — it must not be pressable — and a disabled
 * button is out of the tab order, which would put the reason out of a keyboard user's reach.
 * So the wrapper is the control as far as assistive tech is concerned: focusable,
 * `aria-disabled`, and named with the reason. It is also the tooltip's trigger, so hovering and
 * tabbing surface exactly the same sentence.
 */
function BlockedAction({
  label,
  reason,
  children,
}: {
  label: string;
  reason: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-disabled="true"
          aria-label={`${label} — unavailable. ${reason}`}
          className="inline-flex cursor-not-allowed rounded-button"
          role="button"
          tabIndex={0}
        >
          <span aria-hidden="true" className="contents">
            {children}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-[min(16rem,calc(100vw-1rem))] text-pretty wrap-anywhere">
        {reason}
      </TooltipContent>
    </Tooltip>
  );
}

export interface PowerControlsProps {
  server: Pick<Server, 'id' | 'name' | 'status'> &
    Partial<Pick<Server, 'permissions'>> &
    Pick<ServerSummary, 'powerPermissions' | 'bedrockIssue'>;
  /** Icon-only buttons for dense rows. Still 44px, still labelled. */
  dense?: boolean;
  /** Renders the live status pill beside the buttons. Use on a page watching one server. */
  showStatus?: boolean;
  /** Hide Kill where the surrounding UI has no room for a confirmation. */
  showKill?: boolean;
  className?: string;
}

export function PowerControls({
  server,
  dense = false,
  showStatus = false,
  showKill = true,
  className,
}: PowerControlsProps) {
  const queryClient = useQueryClient();
  const [killTarget, setKillTarget] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const killButton = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const sending = useRef(false);
  // Server details carry all grants. Older summaries have no power hints.
  const grants = server.permissions
    ? server.permissions.includes('server.view')
      ? server.permissions
      : []
    : server.powerPermissions;
  function allowed(action: PowerAction) {
    return !!grants?.includes(POWER_ACTION_PERMISSION[action]) && (showKill || action !== 'kill');
  }
  function blockedReason(action: PowerAction) {
    const reason = powerBlockedReason(server.status, action, allowed('start'));
    if (reason || !server.bedrockIssue || (action !== 'start' && action !== 'restart'))
      return reason;
    return bedrockIssueMessages[server.bedrockIssue];
  }
  const visible = ACTIONS.filter(({ action }) => allowed(action));
  const canKill = allowed('kill') && !powerBlockedReason(server.status, 'kill');
  const confirmingKill = killTarget === server.id && canKill;
  useEffect(() => {
    if (!confirmingKill) setKillTarget(null);
  }, [confirmingKill]);
  const hintId = useId();

  const power = useMutation({
    mutationFn: (action: PowerAction) =>
      api.post<Server>(`/servers/${server.id}/power`, {
        action,
        // `force` skips the graceful stop command. Kill is the only action that means it.
        force: action === 'kill',
      }),
    onSuccess: (updated, action) => {
      // The API's answer carries the real new status. Writing it straight into the cache is
      // honest; guessing `running` from a Start press would not be.
      queryClient.setQueryData(queryKeys.servers.detail(server.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.all });

      toast.create({
        title: `${server.name} is ${SERVER_STATUS_LABELS[updated.status].toLowerCase()}`,
        description:
          action === 'kill'
            ? updated.permissions.includes('console.read')
              ? 'The process was killed. Check the console for an unclean shutdown.'
              : 'The process was killed. Unsaved progress may be lost.'
            : SERVER_STATUS_HINTS[updated.status],
        type: updated.status === 'crashed' ? 'error' : 'info',
      });
    },
    onSettled: () => {
      sending.current = false;
    },
    onError: (error: unknown, action) => {
      if (error instanceof ApiError && [403, 404].includes(error.status))
        void queryClient.invalidateQueries({ queryKey: queryKeys.servers.all });
      toast.create({
        title: `Couldn’t ${action} ${server.name}`,
        description: errorMessage(error),
        type: 'error',
      });
    },
  });

  const busy = power.isPending;
  function send(action: PowerAction) {
    if (sending.current || busy || !allowed(action) || blockedReason(action)) return;
    sending.current = true;
    power.mutate(action);
  }

  if (!visible.length && !showStatus && !showKill) return null;

  return (
    <div
      ref={root}
      onFocus={({ currentTarget, target }) => {
        if (target === currentTarget) currentTarget.scrollIntoView?.({ block: 'center' });
      }}
      role="group"
      aria-label={`Power controls for ${server.name}`}
      tabIndex={-1}
      className={cn('flex min-w-0 flex-wrap items-center gap-2 rounded-button', className)}
      {...(showStatus && isTransitional(server.status) ? { 'aria-describedby': hintId } : {})}
    >
      {showStatus ? (
        <div className="flex items-center gap-2 pe-1">
          <StatusPill live size="md" status={server.status} />
          {isTransitional(server.status) ? (
            <span className="text-caption text-label-secondary" id={hintId}>
              {SERVER_STATUS_HINTS[server.status]}
            </span>
          ) : null}
        </div>
      ) : null}

      {visible.length === 0 && showKill ? (
        <span className="text-caption text-label-secondary wrap-anywhere">
          Ask the server owner for power access.
        </span>
      ) : null}
      {visible.map((spec) => {
        const Icon = spec.icon;
        const reason = blockedReason(spec.action);
        const isThisPending = busy && power.variables === spec.action;
        const destructive = spec.action === 'kill';

        // Kill stays monochrome in the row. Red here is an *action* wearing the colour this
        // system spends only on *state* (DESIGN §2), sitting inches from a red `Crashed` dot
        // that means something else entirely. What Kill costs is said in the confirmation
        // it always opens — that dialog keeps the chroma, on its destructive confirm button.
        const shared = cn(
          'h-11 rounded-button font-medium',
          dense ? 'w-11 px-0' : 'px-4 text-subhead',
        );

        if (reason) {
          return (
            <BlockedAction key={spec.action} label={spec.label} reason={reason}>
              <Button className={shared} disabled size="lg" variant="outline">
                <Icon aria-hidden />
                {dense ? null : spec.label}
              </Button>
            </BlockedAction>
          );
        }

        return (
          <Tooltip key={spec.action}>
            <TooltipTrigger asChild>
              <Button
                ref={destructive ? killButton : undefined}
                {...(dense ? { 'aria-label': `${spec.label} ${server.name}` } : {})}
                className={shared}
                // Loading keeps the button's width — the row must not reflow mid-request.
                isLoading={isThisPending}
                onClick={() => {
                  if (sending.current || busy) return;
                  if (destructive) {
                    setKillTarget(server.id);
                    return;
                  }
                  send(spec.action);
                }}
                size="lg"
                variant="outline"
              >
                <Icon aria-hidden />
                {dense ? null : spec.label}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="max-w-[calc(100vw-1rem)] wrap-anywhere">
              {destructive ? 'Kill the process immediately' : `${spec.label} ${server.name}`}
            </TooltipContent>
          </Tooltip>
        );
      })}

      {/*
        Kill is the one power action that can lose data, so it names what it costs rather than
        asking "are you sure". Escape closes it and focus returns to the trigger — Ark's dialog
        handles both.
      */}
      <AlertDialog
        initialFocusEl={() => cancel.current}
        finalFocusEl={() => killButton.current ?? root.current}
        onOpenChange={({ open }) => {
          if (!open) setKillTarget(null);
        }}
        open={confirmingKill}
      >
        <AlertDialogContent size="sm" className="[--space:min(1.5rem,5vw)]">
          <AlertDialogBody
            role="region"
            tabIndex={0}
            aria-label="Consequences of killing the process"
            className="flex flex-col gap-3 text-subhead text-label-secondary wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
          >
            <AlertDialogTitle className="font-sans text-title-3 font-semibold text-label">
              Kill {server.name}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-subhead text-label">
              Unsaved progress will be lost. A forced stop can corrupt the world.
            </AlertDialogDescription>
            <p>
              Use Stop first. Kill sends SIGKILL immediately, without giving the game time to save.
              Existing backups are unaffected.
            </p>
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel
              ref={cancel}
              className="h-auto min-h-11 max-w-full rounded-button px-2 py-2 text-subhead font-medium whitespace-normal"
            >
              Keep it running
            </AlertDialogCancel>
            <AlertDialogAction
              className="h-auto min-h-11 max-w-full rounded-button px-2 py-2 text-subhead font-medium whitespace-normal"
              isLoading={busy && power.variables === 'kill'}
              onClick={() => {
                if (!confirmingKill) return;
                setKillTarget(null);
                send('kill');
              }}
              variant="destructive"
            >
              Kill the process
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
