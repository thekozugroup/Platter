import { useState, type ReactElement } from 'react';
import type { BlueprintSummary, ServerSummary } from '@platter/shared';
import { GameIcon, type GameIconSize } from '@/components/common/game-icon';
import { useServerModpack } from '@/hooks';
import { cn } from '@/lib/utils';

// The server list only identifies the provider. Load artwork separately for
// published packs, so an offline registry never holds up the server list.

/** `GameIcon`'s sizes, in pixels, so the artwork lands on the same grid as the mark. */
const SIZE_CLASS: Record<GameIconSize, string> = {
  xs: 'size-5',
  sm: 'size-7',
  md: 'size-11',
  lg: 'size-16',
};

export interface ServerMarkProps {
  serverId: string;
  modpackSource?: ServerSummary['modpackSource'];
  serverName: string;
  blueprintKey: string;
  /** The game's own mark, used until a pack resolves and whenever one does not. */
  blueprint?: Pick<BlueprintSummary, 'icon'> | undefined;
  size?: GameIconSize;
  /** Accessible name. Omit where the server's name is already written beside the mark. */
  label?: string | undefined;
  className?: string | undefined;
}

export function ServerMark({
  serverId,
  modpackSource,
  serverName,
  blueprintKey,
  blueprint,
  size = 'md',
  label,
  className,
}: ServerMarkProps) {
  const mark = (
    <GameIcon
      blueprintKey={blueprintKey}
      className={className}
      glyph={blueprint?.icon.glyph}
      hue={blueprint?.icon.hue}
      monogram={blueprint?.icon.monogram}
      name={serverName}
      size={size}
      {...(label ? { label } : {})}
    />
  );

  // An older API omits the hint. Only Java Edition supports published packs.
  if (modpackSource === null || blueprintKey !== 'minecraft-java') return mark;
  return (
    <PackArtwork
      key={serverId}
      serverId={serverId}
      className={className}
      size={size}
      label={label}
      fallback={mark}
    />
  );
}

function PackArtwork({
  serverId,
  fallback,
  size,
  label,
  className,
}: Pick<ServerMarkProps, 'serverId' | 'label' | 'className'> & {
  fallback: ReactElement;
  size: GameIconSize;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const modpack = useServerModpack(serverId);
  const iconUrl = modpack.data?.modpack?.iconUrl;
  if (!iconUrl || iconUrl === failed) return fallback;
  return (
    <img
      alt=""
      className={cn('shrink-0 bg-fill-tertiary object-cover', SIZE_CLASS[size], className)}
      loading="lazy"
      onError={() => setFailed(iconUrl)}
      src={iconUrl}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    />
  );
}
