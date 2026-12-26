import {
  formatMegabytes,
  jvmHeapMb,
  minecraftHeapProblem,
  minecraftHeapWarning,
  modpackJavaVersions,
  type BlueprintVariable,
} from '@platter/shared';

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
      selected === '8'
        ? 'This bundled Java 8 build lacks recent security fixes. Choose a pack for a newer Minecraft release if possible.'
        : selected === '16'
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

/** The advanced input's description stays associated with the control via aria-describedby. */
export function heapGuidance(variables: readonly BlueprintVariable[], warning: string | undefined) {
  if (!warning) return variables;
  return variables.map((variable) =>
    variable.key === 'MEMORY' ? { ...variable, description: warning } : variable,
  );
}

/** Pack requirements vary. Report Platter's settings without guessing what the pack needs. */
export function packMemoryHint(
  memoryMb: number,
  variables: Readonly<Partial<Record<string, string>>>,
) {
  const limit = formatMegabytes(memoryMb);
  if (variables.MEMORY) {
    if (/^\d+$/.test(variables.MEMORY))
      return `Custom Java heap. Unitless values are bytes. Use K, M or G when editing the heap and keep it below the ${limit} limit.`;
    const problem = minecraftHeapProblem(variables.MEMORY, memoryMb);
    if (problem) return 'Custom Java heap. ' + problem;
    const warning = minecraftHeapWarning(variables.MEMORY, memoryMb);
    if (warning) return 'Custom Java heap. ' + warning;
  }
  // The image accepts either one heap size, separate sizes or explicit JVM flags.
  const custom =
    variables.MEMORY ||
    variables.INIT_MEMORY ||
    variables.MAX_MEMORY ||
    /(?:^|\s)(?:-Xm[sx]|-XX:(?:Initial|Max)HeapSize=)/.test(variables.JVM_OPTS ?? '');
  return custom
    ? `Custom Java heap. Keep it below the ${limit} limit and check the pack’s memory needs on Modrinth.`
    : `Java heap ${formatMegabytes(jvmHeapMb(memoryMb))} of ${limit}. Check the pack’s memory needs on Modrinth.`;
}
