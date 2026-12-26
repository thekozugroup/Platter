import { Link } from 'react-router';
import { formatMegabytes, type BlueprintSummary, type ServerSummary } from '@platter/shared';
import { connectAddress } from '@/components/common/connect-address';
import { ServerMark } from '@/components/servers/server-mark';
import { StatusPill } from '@/components/common/status-pill';
import { cn } from '@/lib/utils';

/**
 * The server card — the most repeated object in the product, and the one that sets the tone.
 *
 * White, one hairline, 12px radius, **no shadow at rest**. Colour comes from the game mark
 * and the status dot; everything else is ink and four greys.
 *
 * Two implementation notes worth keeping:
 *
 * - **No frost.** A grid of these repeats, and `backdrop-filter` on a repeated element forces
 *   a compositing layer that repaints as the page scrolls behind it.
 * - **The hover lift animates opacity, not `box-shadow`.** Animating a shadow repaints every
 *   frame. The shadow lives on an `::after` pseudo-element that fades in, so the only animated
 *   properties are `opacity` and `translate`.
 */

export interface ServerCardProps {
  server: ServerSummary;
  /**
   * The matching entry from `GET /blueprints`. Supplies the real monogram, hue and game name;
   * without it the card falls back to a deterministic mark derived from the blueprint key.
   */
  blueprint?: BlueprintSummary | undefined;
  className?: string;
}

/**
 * `Java Edition` — which build of the game this is, or `null` when the blueprint is simply
 * the game itself.
 *
 * Nine of the twelve shipped blueprints have `game === name`, so anything that prints both
 * unconditionally reads "Valheim / Valheim". The two that differ spell the game out twice
 * ("Minecraft" / "Minecraft: Java Edition"), so the prefix comes off as well.
 */
export function blueprintEdition(blueprint: BlueprintSummary): string | null {
  if (blueprint.name === blueprint.game) return null;
  return blueprint.name.startsWith(`${blueprint.game}: `)
    ? blueprint.name.slice(blueprint.game.length + 2)
    : blueprint.name;
}

/** `Minecraft · Java Edition` — the game first, then which build of it is running. */
export function blueprintSubtitle(
  blueprintKey: string,
  blueprint?: BlueprintSummary | undefined,
): string {
  if (!blueprint) return blueprintKey;
  const edition = blueprintEdition(blueprint);
  return edition === null ? blueprint.game : `${blueprint.game} · ${edition}`;
}

// Size columns from the available space and the user's preferred text size.
export const serverGrid = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,24rem),1fr))] gap-4';
const cardHeading = 'flex flex-wrap items-start gap-3 p-4 px-[min(1rem,7%)]';
const cardDetails =
  'flex flex-wrap items-center justify-between gap-3 border-t border-separator px-[min(1rem,7%)] py-3';
const identity = 'min-w-0 flex-1 basis-32';

/**
 * The card surface, shared with the list rows so a grid and a list of the same servers do not
 * drift into two different materials.
 */
export const cardSurface = cn(
  'relative rounded-md border border-separator-strong bg-surface',
  'after:pointer-events-none after:absolute after:inset-0 after:rounded-md',
  'after:shadow-3 after:opacity-0 after:transition-opacity after:duration-150 after:ease-standard',
);

/** Allocation and player count. Monospace, tabular, so it does not jitter as numbers tick. */
function cardDetail(server: ServerSummary): string {
  const parts = [formatMegabytes(server.memoryMb)];
  if (server.playersOnline !== null && server.playersMax !== null) {
    parts.push(`${server.playersOnline}/${server.playersMax} online`);
  }
  return parts.join(' · ');
}

export function ServerCard({ server, blueprint, className }: ServerCardProps) {
  const subtitle = blueprintSubtitle(server.blueprintKey, blueprint);
  const detail = cardDetail(server);
  const address = connectAddress(server);

  return (
    <Link
      className={cn(
        'group @container/server min-w-0 block transition-[translate,opacity] duration-150 ease-standard',
        cardSurface,
        // Tailwind v4 gates `hover:` behind `@media (hover: hover)`, so touch devices never
        // get a lift that sticks after the tap.
        'hover:-translate-y-0.5 hover:after:opacity-100',
        'active:translate-y-0',
        'motion-reduce:translate-y-0! motion-reduce:transition-none!',
        className,
      )}
      to={`/servers/${server.id}`}
    >
      <div className={cardHeading}>
        <ServerMark
          className="@max-[15rem]/server:hidden"
          blueprint={blueprint}
          blueprintKey={server.blueprintKey}
          serverId={server.id}
          serverName={server.name}
          modpackSource={server.modpackSource}
          size="md"
        />

        <div className={identity}>
          {/* font-sans on purpose: h3 inherits the pixel display face, which is unreadable here. */}
          <h3
            className="line-clamp-2 wrap-anywhere font-sans text-body font-semibold tracking-title text-label"
            title={server.name}
          >
            {server.name}
          </h3>
          <p
            className="mt-0.5 line-clamp-2 wrap-anywhere text-footnote text-label-secondary"
            title={subtitle}
          >
            {subtitle}
          </p>
        </div>

        <StatusPill
          className="mt-0.5 h-auto min-h-6 max-w-full py-0.5 whitespace-normal wrap-anywhere"
          status={server.status}
        />
      </div>

      <div className={cardDetails}>
        <code
          className="min-w-0 flex-1 basis-36 line-clamp-3 wrap-anywhere font-mono text-caption text-label-secondary"
          title={address ?? undefined}
        >
          {server.bedrockIssue
            ? 'Check Bedrock setup'
            : (address ?? 'Address assigned during install')}
        </code>
        <span className="tabular min-w-0 wrap-anywhere font-mono text-caption text-label-secondary">
          {detail}
        </span>
      </div>
    </Link>
  );
}

/**
 * The card's shape while the list loads. A skeleton rather than a spinner, because the shape
 * is known and the grid should not reflow when the data lands.
 */
export function ServerCardSkeleton({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn(cardSurface, '@container/server min-w-0', className)}>
      <div className={cardHeading}>
        <div className="skeleton size-11 rounded-sm @max-[15rem]/server:hidden" />
        <div className={cn(identity, 'flex flex-col gap-2 pt-1')}>
          <div className="skeleton h-4 w-40 max-w-full rounded-xs" />
          <div className="skeleton h-3 w-28 max-w-full rounded-xs" />
        </div>
        <div className="skeleton h-6 w-20 rounded-pill" />
      </div>
      <div className={cardDetails}>
        <div className="skeleton h-3 min-w-0 flex-1 basis-36 max-w-full rounded-xs" />
        <div className="skeleton h-3 w-16 rounded-xs" />
      </div>
    </div>
  );
}
