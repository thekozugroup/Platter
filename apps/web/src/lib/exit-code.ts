/** Exit codes are clues. Docker reports an out-of-memory kill separately. */
export interface ExitCodeExplanation {
  /** What happened, in one sentence. */
  summary: string;
  /** The next thing to try, or null when the console is the only honest advice. */
  fix: string | null;
}

const SIGNAL_NAMES: Record<number, string> = {
  2: 'SIGINT',
  9: 'SIGKILL',
  15: 'SIGTERM',
};

export function describeExitCode(code: number | null): ExitCodeExplanation | null {
  if (code === null) return null;

  switch (code) {
    case 0:
      return {
        summary: 'The process ended cleanly, so something inside the server asked it to shut down.',
        fix: 'A stop command in the console, a scheduled restart, or a plugin shutting the world down all look like this.',
      };
    case 1:
      return {
        summary: 'The server stopped with an error of its own.',
        fix: 'A mod or plugin that will not load, or a line the config file could not parse, are the usual causes.',
      };
    case 127:
      return {
        summary: 'The start command was not found inside the container image.',
        fix: 'Check the server type and version in Settings — a jar the image cannot fetch reads like this.',
      };
    case 137:
      return {
        summary:
          'A forced stop (SIGKILL) can cause this exit. The code alone cannot confirm an out-of-memory kill.',
        fix: null,
      };
    case 143:
      return {
        summary: 'Something asked the process to stop and it did.',
        fix: 'If you did not stop it, the node itself was probably restarting or shutting down.',
      };
    default:
      break;
  }

  if (code > 128 && code < 160) {
    const signal = code - 128;
    const name = SIGNAL_NAMES[signal];
    return {
      summary: `The process was stopped by signal ${signal}${name ? ` (${name})` : ''} rather than exiting on its own.`,
      fix: null,
    };
  }

  return {
    summary: 'The meaning of this code depends on the server software.',
    fix: null,
  };
}
