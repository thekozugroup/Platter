import { formatBytes, formatRelativeTime, type ModpackVersion } from '@platter/shared';
import { packRuntime } from './pack-runtime';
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
  projectTitle,
  versions,
  target,
  javaVersion,
  memoryHint,
  fixed = false,
  onChange,
}: {
  label: string;
  projectTitle: string;
  versions: readonly ModpackVersion[];
  target: PackTarget;
  javaVersion?: string;
  memoryHint?: string;
  fixed?: boolean;
  onChange: (target: PackTarget) => void;
}) {
  const { version, gameVersion } = target;
  const runtime = packRuntime(gameVersion, javaVersion);
  const counts = new Map<string, number>();
  for (const { versionNumber } of versions) {
    counts.set(versionNumber, (counts.get(versionNumber) ?? 0) + 1);
  }
  const targetsVary = versions.some(
    (item) =>
      item.loaders[0] !== versions[0]?.loaders[0] ||
      item.gameVersions[0] !== versions[0]?.gameVersions[0],
  );
  const releaseName = version?.name.trim();
  const distinctName =
    version &&
    releaseName !== version.versionNumber &&
    releaseName !== projectTitle &&
    releaseName !== `${projectTitle} ${version.versionNumber}`;
  return (
    <div
      className="flex min-w-0 max-w-xl flex-col gap-4"
      role={fixed ? 'group' : undefined}
      aria-label={fixed ? label : undefined}
    >
      <Field className="min-w-0">
        {fixed && version ? (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-subhead font-medium text-label">{label}</span>
            <p className="text-body text-label wrap-anywhere">
              {version.versionNumber} ·{' '}
              {version.versionType === 'release' ? 'Stable' : version.versionType}
            </p>
          </div>
        ) : (
          <>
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
                  {item.versionNumber} ·{' '}
                  {item.versionType === 'release' ? 'Stable' : item.versionType}
                  {(counts.get(item.versionNumber) ?? 0) > 1 ? ` · ID ${item.id}` : ''}
                  {targetsVary
                    ? ` · ${item.loaders.map(packLoaderName).join(', ')} · ${item.gameVersions.join(', ')}`
                    : ''}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </>
        )}
        {version ? (
          <FieldHelper className="text-label-secondary wrap-anywhere" aria-live="polite">
            {distinctName ? <span className="block">{releaseName}</span> : null}
            {/* Long identifiers may be clipped inside the native select on a phone. */}
            {!fixed &&
            version.versionNumber.length > 12 &&
            !(distinctName && releaseName?.includes(version.versionNumber)) ? (
              <span className="block">{version.versionNumber}</span>
            ) : null}
            <span className="block">
              {packLoaderName(target.loader)} · Minecraft{' '}
              {gameVersion || version.gameVersions.join(', ')}
              {gameVersion ? ` · ${runtime.label}` : ''}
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
      {version && memoryHint ? (
        <p className="max-w-prose text-subhead text-label-secondary">{memoryHint}</p>
      ) : null}
      {version && runtime.warning ? (
        <p className="text-subhead text-label" role="status">
          {runtime.warning}
        </p>
      ) : null}
      {version && version.versionType !== 'release' ? (
        <p className="text-subhead text-label-secondary" role="status">
          This {version.versionType} build is a prerelease. It may contain unfinished changes.
        </p>
      ) : null}
    </div>
  );
}
