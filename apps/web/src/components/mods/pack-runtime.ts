import { modpackJavaVersions, type BlueprintVariable } from '@platter/shared';

/** Mirror the server's choice when a pack is selected or an old pin is repaired. */
export function packRuntime(gameVersion: string, preferred?: string) {
  const allowed = modpackJavaVersions(gameVersion);
  const selected = preferred && allowed.includes(preferred) ? preferred : allowed[0];
  const locked = allowed.length === 1;
  return {
    selected,
    locked,
    label: `Java ${selected}${locked ? ' required' : ''}`,
    warning:
      selected === '16'
        ? 'Java 16 no longer receives security updates. Choose a newer Minecraft release if possible.'
        : null,
    variable: (variable: BlueprintVariable): BlueprintVariable =>
      variable.key === 'JAVA_VERSION'
        ? {
            ...variable,
            options: variable.options.filter((option) => allowed.includes(option.value)),
          }
        : variable,
  };
}
