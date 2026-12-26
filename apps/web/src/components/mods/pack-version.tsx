import {
  formatBytes,
  formatRelativeTime,
  requiresJava25,
  type ModpackVersion,
} from '@platter/shared';
import { Field, FieldHelper, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';

export function packLoaderName(loader: string) {
  switch (loader.trim().toLowerCase()) {
    case 'fabric':
      return 'Fabric';
    case 'forge':
      return 'Forge';
    case 'neoforge':
      return 'NeoForge';
    case 'quilt':
      return 'Quilt';
    default:
      return loader;
  }
}

export interface PackTarget {
  version: ModpackVersion | null;
  gameVersion: string;
  loader: ModpackVersion['loaders'][number] | '';
}

/** Only single-target releases can be pinned. Fail closed on ambiguous metadata. */
export function packTarget(version: ModpackVersion | null): PackTarget {
  return {
    version,
    gameVersion: version?.gameVersions.length === 1 ? version.gameVersions[0]! : '',
    loader: version?.loaders.length === 1 ? version.loaders[0]! : '',
  };
}

export function PackVersion({
  label,
  versions,
  target,
  onChange,
}: {
  label: string;
  versions: readonly ModpackVersion[];
  target: PackTarget;
  onChange: (target: PackTarget) => void;
}) {
  const { version, gameVersion } = target;
  return (
    <div className="flex min-w-0 max-w-xl flex-col gap-4">
      <Field className="min-w-0">
        <FieldLabel>{label}</FieldLabel>
        <NativeSelect
          className="min-w-0 w-full [&>select]:h-11 [&>select:has(option[value='']:checked)]:text-label-secondary! [&>select:focus-visible]:ring-ring/72"
          onChange={(event) =>
            onChange(packTarget(versions.find((v) => v.id === event.target.value) ?? null))
          }
          value={version?.id ?? ''}
        >
          <NativeSelectOption disabled value="">
            Choose a version
          </NativeSelectOption>
          {versions.map((item) => (
            <NativeSelectOption key={item.id} value={item.id}>
              {item.versionNumber} · {item.versionType === 'release' ? 'Stable' : item.versionType}{' '}
              · {item.loaders.map(packLoaderName).join(', ')} · {item.gameVersions.join(', ')}
              {versions.some(
                (other) => other.id !== item.id && other.versionNumber === item.versionNumber,
              )
                ? ` · ${item.id}`
                : ''}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {version ? (
          <FieldHelper className="text-label-secondary wrap-anywhere" aria-live="polite">
            <span className="block">{version.name}</span>
            <span className="block">
              {version.versionNumber} · {packLoaderName(target.loader)} · Minecraft{' '}
              {gameVersion || version.gameVersions.join(', ')}
              {requiresJava25(gameVersion) ? ' · Java 25 required' : ''}
            </span>
            <time
              dateTime={version.datePublished}
              title={new Date(version.datePublished).toLocaleString()}
            >
              {formatRelativeTime(version.datePublished)}
            </time>
            {' · '}
            {formatBytes(version.size)} archive · ID {version.id}
          </FieldHelper>
        ) : null}
      </Field>
      {version && version.versionType !== 'release' ? (
        <p className="text-subhead text-label-secondary" role="status">
          This {version.versionType} build is a prerelease. It may contain unfinished changes.
        </p>
      ) : null}
    </div>
  );
}
