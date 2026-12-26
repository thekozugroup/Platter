import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Link } from 'react-router';
import {
  bedrockPublicIpSchema,
  bedrockTransport,
  type Server,
  type ServerAllocation,
} from '@platter/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useEnableBedrockSignal } from '@/hooks/use-network';
import { ApiError } from '@/lib/api-client';

const action = 'min-h-11 h-auto max-w-full whitespace-normal wrap-anywhere px-4 py-2 text-subhead';

function requestProblem(error: Error) {
  if (error instanceof ApiError) {
    if (error.code === 'no_allocation_available')
      return 'That number is in use. Free it or change the game port, then set up TCP again.';
    if (error.status === 403)
      return 'You need permission to view the server and change settings and ports.';
    if (error.status === 409)
      return 'The server is busy or its settings changed. Check the version and port again while stopped.';
    if (error.status === 422) return 'Check the IPv4 address, then try again.';
  }
  return 'Could not confirm the change. Refresh Network before trying again.';
}

// The trigger is mounted again after cancellation. Resolve the current
// target on the next frame, without moving focus if the user moved on.
function restoreFocus(
  trigger: RefObject<HTMLButtonElement | null>,
  fallback: RefObject<HTMLElement | null>,
) {
  if (document.activeElement === document.body) (trigger.current ?? fallback.current)?.focus();
}

function Setup({
  id,
  port,
  revision,
  onReview,
  fallback,
}: {
  id: string;
  port: number;
  revision: string;
  onReview: (open: boolean) => void;
  fallback: RefObject<HTMLElement | null>;
}) {
  const change = useEnableBedrockSignal(id);
  const [open, setOpen] = useState(false);
  const [ip, setIp] = useState('');
  const entered = bedrockPublicIpSchema.safeParse(ip);
  const field = useId();
  const input = useRef<HTMLInputElement>(null);
  const restore = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const error = change.error ? requestProblem(change.error) : null;
  const invalid = ip.length > 0 && !entered.success;

  useLayoutEffect(() => {
    if (!open || change.isSuccess) {
      if (restore.current) restoreFocus(trigger, fallback);
      restore.current = false;
      return;
    }
    input.current?.focus();
    return () => {
      if (restore.current) {
        requestAnimationFrame(() => restoreFocus(trigger, fallback));
      }
    };
  }, [open, fallback, change.isSuccess]);

  if (change.isSuccess)
    return <p role="status">TCP reserved on {port}. The server stays stopped.</p>;
  if (!open)
    return (
      <Button
        ref={trigger}
        variant="outline"
        type="button"
        className={action}
        onClick={() => {
          onReview(true);
          setOpen(true);
        }}
      >
        Set up TCP
      </Button>
    );
  return (
    <form
      onFocus={() => {
        restore.current = true;
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          restore.current = false;
      }}
      aria-label="Set up Bedrock TCP"
      className="flex w-full min-w-0 flex-col items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!entered.success || submitting.current || change.isPending) return;
        submitting.current = true;
        change.mutate(
          {
            expectedGamePort: port,
            expectedSettingsRevision: revision,
            publicIp: entered.data,
            enableTcp: true,
          },
          {
            onSuccess: () => onReview(false),
            onSettled: () => {
              submitting.current = false;
            },
          },
        );
      }}
    >
      <div className="flex w-full min-w-0 flex-col gap-1.5">
        <label htmlFor={field} className="font-medium text-label">
          Player-facing IPv4 address
        </label>
        <Input
          id={field}
          ref={input}
          className="min-h-11 w-full max-w-sm font-mono text-body"
          aria-invalid={invalid}
          aria-describedby={`${field}-help` + (invalid ? ` ${field}-error` : '')}
          autoComplete="off"
          spellCheck={false}
          readOnly={change.isPending}
          maxLength={64}
          value={ip}
          onChange={(event) => {
            if (change.isPending) return;
            setIp(event.target.value);
            if (change.isError) change.reset();
          }}
        />
        <p id={`${field}-help`}>
          Use the game host’s LAN address for local play or the router’s public IPv4 address for
          internet play. Players will see this address.
        </p>
        {invalid ? (
          <p id={`${field}-error`} className="text-danger">
            Enter a reachable IPv4 address without a port.
          </p>
        ) : null}
      </div>
      <p>
        On next start, Docker will publish TCP on {port} alongside UDP. Check your firewall and back
        up the world before starting. Platter leaves your router settings alone.
      </p>
      {error ? (
        <p role="alert" className="text-danger">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          className={action}
          disabled={!entered.success || change.isPending}
          isLoading={change.isPending}
        >
          Enable TCP on {port}
        </Button>
        <Button
          type="button"
          className={action}
          variant="ghost"
          disabled={change.isPending}
          onClick={() => {
            restore.current = true;
            setIp('');
            change.reset();
            onReview(false);
            setOpen(false);
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

type BedrockServer = Pick<Server, 'id' | 'permissions' | 'status'> &
  Partial<Pick<Server, 'settingsRevision' | 'variables'>>;

export function BedrockConnection({
  server,
  allocations,
  canChange,
}: {
  server: BedrockServer;
  allocations: readonly ServerAllocation[];
  canChange: boolean;
}) {
  const section = useRef<HTMLElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const [reviewed, setReviewed] = useState<string | null>(null);
  const title = useId();
  const game = allocations.find(
    (row) => row.name === 'game' && row.primary && row.protocol === 'udp',
  );
  const signal = allocations.find(
    (row) => row.name === 'signal' && !row.primary && row.protocol === 'tcp',
  );
  const paired =
    !!game && !!signal && game.hostPort === signal.hostPort && game.hostIp === signal.hostIp;
  const transport = bedrockTransport(server.variables?.VERSION ?? 'LATEST');
  const allowed =
    server.permissions.includes('server.view') &&
    server.permissions.includes('server.update') &&
    server.permissions.includes('settings.write') &&
    server.settingsRevision;
  // A 409 refresh can unmount the obsolete form. Keep the reason
  // outside that form and discard any address the operator entered.
  const snapshot = JSON.stringify([server.id, allowed, game?.hostPort, game?.hostIp, transport]);
  const stale = Boolean(allowed && canChange && !paired && reviewed && reviewed !== snapshot);
  useLayoutEffect(() => {
    if (stale && document.activeElement === document.body) notice.current?.focus();
  }, [stale]);
  const help = (
    <Link
      to={`/servers/${server.id}/settings`}
      className="inline-flex min-h-11 max-w-full items-center underline underline-offset-4"
    >
      Review Bedrock settings
    </Link>
  );
  return (
    <section
      aria-labelledby={title}
      ref={section}
      tabIndex={-1}
      className="flex min-w-0 max-w-prose flex-col items-start gap-2 text-subhead text-label-secondary wrap-anywhere"
    >
      <h3 id={title} className="font-medium text-label">
        Bedrock connections
      </h3>
      <div role="status">
        {paired ? (
          <p>
            TCP and UDP share port {game.hostPort}. Stop the server before changing the number. Both
            ports move together.
          </p>
        ) : !game || allocations.length !== 1 || game.hostIp !== '0.0.0.0' ? (
          <p>Check the assigned addresses and ports with the host before starting Bedrock.</p>
        ) : transport === 'legacy' || transport === 'custom' ? (
          <p>
            This setup keeps UDP only. To use TCP, select a supported version in Settings, stop the
            server and return here before starting.
          </p>
        ) : transport === 'unsupported' ? (
          <p>
            Choose LATEST, PREVIEW or a game release from 1.26.70 onward in Settings before setting
            up TCP.
          </p>
        ) : (
          <p>
            Only UDP is reserved. This version also needs TCP on {game.hostPort} to let players
            connect.{' '}
            {!allowed
              ? 'Ask a server or port administrator to set it up.'
              : !canChange
                ? 'Stop the server to set up TCP.'
                : 'You can keep the game port number.'}
          </p>
        )}
      </div>
      {stale ? (
        <p role="alert" tabIndex={-1} ref={notice} className="font-medium text-label">
          Settings or ports changed. Review the server and set up TCP again.
        </p>
      ) : null}
      {game &&
      allocations.length === 1 &&
      game.hostIp === '0.0.0.0' &&
      transport === 'nethernet' &&
      canChange &&
      allowed ? (
        <Setup
          key={snapshot}
          onReview={(open) => setReviewed(open ? snapshot : null)}
          id={server.id}
          port={game.hostPort}
          revision={allowed}
          fallback={section}
        />
      ) : server.permissions.includes('server.update') && (transport !== 'nethernet' || paired) ? (
        help
      ) : null}
    </section>
  );
}
