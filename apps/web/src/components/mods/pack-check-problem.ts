import { modpackCheckProblemSchema, type ModpackCheckProblem } from '@platter/shared';
import { ApiError } from '@/lib/api-client';

const guidance = {
  metadata: {
    message:
      'File checks need a published SHA-512 checksum and a direct Modrinth release download.',
    retryable: false,
  },
  index: {
    message:
      'Platter could not read the pack index. Ask the pack author to check its format and size.',
    retryable: false,
  },
  integrity: {
    message:
      'The archive was incomplete or failed its checksum. Try again later or contact the pack author.',
    retryable: true,
  },
  limits: {
    message:
      'This pack exceeds the check limit of 2,048 required mod JARs or 4 GiB. Review the mod list on Modrinth.',
    retryable: false,
  },
  overrides: {
    message:
      'Platter could not tell which bundled files replace indexed mods. Check the archive with the pack author.',
    retryable: false,
  },
  scratch: {
    message:
      'Platter needs temporary space for the archive. Check free space and write access on the panel host.',
    retryable: true,
  },
} satisfies Record<ModpackCheckProblem, { message: string; retryable: boolean }>;

export const missingFileMetadata = guidance.metadata.message;

// Only use recognized hints. Registry text, local paths and digests do not
// belong in operator messages or in a screen reader's live region.
export function packCheckProblem(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 503) return null;
  const reason = modpackCheckProblemSchema.safeParse(error.details?.['packCheck']?.[0]);
  if (reason.success) {
    const hint = guidance[reason.data];
    if (hint.retryable && error.retryableOverride === false)
      return {
        message: 'Check the release and panel configuration before another download.',
        retryable: false,
      };
    return hint;
  }
  return error.retryableOverride === false
    ? {
        message:
          'Platter cannot verify this archive. Review the release notes or ask the panel administrator.',
        retryable: false,
      }
    : null;
}
