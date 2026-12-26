import type { FastifyBaseLogger } from 'fastify';

/** Parse server variables once, ignoring values that cannot be container environment strings. */
export function parseServerVariables(
  raw: string,
  serverId: string,
  log?: FastifyBaseLogger,
): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.error({ serverId }, 'server variables column is not valid JSON');
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    // Non-string values would become `[object Object]` in the container environment.
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}
