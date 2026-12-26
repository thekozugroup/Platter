import { describe, expect, it } from 'vitest';
import { describeExitCode } from '@/lib/exit-code.js';

/**
 * The crash banner is the first thing a worried person reads, and for a long time it said
 * "The process stopped with exit code 137" and stopped. These cases guard the translation
 * from that number into a sentence and a next step.
 */
describe('describeExitCode', () => {
  it('treats 137 as a possible forced stop and never diagnoses memory exhaustion from it', () => {
    const explanation = describeExitCode(137);
    expect(explanation?.summary).toContain('SIGKILL');
    expect(explanation?.summary).toContain('cannot confirm an out-of-memory kill');
    expect(explanation?.fix).toBeNull();
  });

  it('does not offer a memory fix for an ordinary error exit', () => {
    const explained = describeExitCode(1);

    expect(explained?.fix).not.toMatch(/memory/i);
  });

  it('names the signal behind any other 128+n code', () => {
    expect(describeExitCode(130)?.summary).toContain('signal 2 (SIGINT)');
    expect(describeExitCode(139)?.summary).toContain('signal 11');
  });

  it('still answers for a code it has no sentence for, and never for a missing one', () => {
    expect(describeExitCode(42)?.summary).toContain('depends on the server software');
    expect(describeExitCode(null)).toBeNull();
  });
});
