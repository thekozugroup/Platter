import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  formatBytes,
  formatCount,
  MAX_PACK_COMPARISON_BYTES,
  modpackPreviewSchema,
  modpackProjectIdSchema,
  previewModpackRequestSchema,
  type ModpackPreview,
  type PreviewModpackRequest,
} from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';
import { api, ApiError } from '@/lib/api-client';
import { missingFileMetadata, packCheckProblem } from './pack-check-problem';
import { FileGroup } from './pack-comparison';
import { packLoaderName, packTarget, type PackTarget } from './pack-version';

type State =
  | { status: 'idle' | 'pending' | 'cancelled' }
  | { status: 'ready'; preview: ModpackPreview }
  | { status: 'error'; message: string; retryable: boolean };

export function PackPreview({ projectId, target }: { projectId: string; target: PackTarget }) {
  const { version, loader, gameVersion } = target;
  if (!version) return null;
  const selected = packTarget(version);
  const request = previewModpackRequestSchema.safeParse({
    versionId: version.id,
    loader,
    gameVersion,
    size: version.size,
  });
  if (version.size > MAX_PACK_COMPARISON_BYTES)
    return (
      <p className="max-w-prose text-subhead text-label-secondary">
        Preview supports pack archives up to 256 MiB.
      </p>
    );
  if (version.fileChecksAvailable === false)
    return (
      <p className="max-w-prose text-subhead text-label-secondary">
        Preview unavailable. {missingFileMetadata}
      </p>
    );
  if (
    !modpackProjectIdSchema.safeParse(projectId).success ||
    !request.success ||
    selected.loader !== loader ||
    selected.gameVersion !== gameVersion
  )
    return null;
  // A new selection must never inherit a transfer, cached paths or old errors.
  return (
    <Preview
      key={JSON.stringify([projectId, request.data])}
      projectId={projectId}
      input={request.data}
    />
  );
}

function problem(error: unknown) {
  const known = packCheckProblem(error);
  if (known) return known;
  if (error instanceof ApiError) {
    if (error.status === 409 || error.status === 404)
      return {
        message: 'This release may have changed. Use Change pack to choose it again.',
        retryable: false,
      };
    if (error.status === 429)
      return { message: 'Too many previews. Wait a minute before trying again.', retryable: true };
    if (error.status === 401 || error.status === 403)
      return { message: 'You do not have permission to preview this archive.', retryable: false };
    if (error.retryableOverride === false)
      return {
        message: 'Preview is unavailable for this release. Check the pack on Modrinth.',
        retryable: false,
      };
  }
  return {
    message: 'Could not read the archive. Try again or continue without a preview.',
    retryable: true,
  };
}

function Contents({ preview }: { preview: ModpackPreview }) {
  const { loader, loaderVersion, overrides, requiredMods } = preview;
  return (
    <>
      <p>
        {packLoaderName(loader)} {loaderVersion ?? 'version unavailable'} ·{' '}
        {overrides
          ? `${formatCount(overrides.count, 'bundled server override')} (${formatBytes(overrides.bytes)})`
          : 'Bundled server overrides unavailable'}
      </p>
      <p>
        Index totals include files replaced by overrides. Published sizes do not predict disk or
        memory use.
      </p>
      {requiredMods.count ? (
        <FileGroup label="Required mod JARs" group={requiredMods} />
      ) : (
        <p>
          No required JARs listed directly under <code>mods/</code>.
        </p>
      )}
    </>
  );
}

function Preview({ projectId, input }: { projectId: string; input: PreviewModpackRequest }) {
  const [state, setState] = useState<State>({ status: 'idle' });
  const active = useRef<AbortController | null>(null);
  const action = useRef<HTMLDivElement>(null);
  const description = useId();
  const ready = state.status === 'ready' ? state.preview : null;
  const error = state.status === 'error' ? state : null;
  const pending = state.status === 'pending';
  const dismiss = !!error && !error.retryable;

  useLayoutEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => {
    const row = action.current;
    if (!(ready || error) || !row?.contains(document.activeElement)) return;
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom > 0 && bounds.top < window.innerHeight)
      row.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  }, [ready, error]);

  async function load() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ status: 'pending' });
    try {
      const data = modpackPreviewSchema.parse(
        await api.post<unknown>(`/modpacks/modrinth/${projectId}/preview`, input, {
          signal: controller.signal,
        }),
      );
      if (
        data.projectId !== projectId ||
        data.versionId !== input.versionId ||
        data.loader !== input.loader ||
        data.gameVersion !== input.gameVersion ||
        data.size !== input.size
      )
        throw new Error('Unexpected release.');
      if (!controller.signal.aborted) setState({ status: 'ready', preview: data });
    } catch (cause) {
      if (!controller.signal.aborted) setState({ status: 'error', ...problem(cause) });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }
  return (
    <div className="flex min-w-0 max-w-2xl flex-col gap-2 text-subhead text-label-secondary wrap-anywhere">
      <div ref={action} className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <PageAction
          type="button"
          variant="outline"
          aria-describedby={description}
          aria-label={dismiss ? 'Dismiss preview error' : undefined}
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
          onClick={() => {
            if (pending) {
              active.current?.abort();
              active.current = null;
              setState({ status: 'cancelled' });
            } else if (ready || dismiss) setState({ status: 'idle' });
            else void load();
          }}
        >
          {pending
            ? 'Cancel preview'
            : ready
              ? 'Hide preview'
              : dismiss
                ? 'Dismiss'
                : error
                  ? 'Retry preview'
                  : 'Preview pack files'}
        </PageAction>
        <div className="min-w-0 max-w-prose flex-1 basis-64">
          <p
            role="status"
            aria-atomic="true"
            className="text-label empty:sr-only"
            id={ready || pending ? description : undefined}
          >
            {pending
              ? 'Verifying the archive and reading its index…'
              : ready
                ? `Pack index · ${formatCount(ready.required.count, 'required file')} (${formatBytes(ready.required.bytes)}) · ${ready.optional.count.toLocaleString()} optional (${formatBytes(ready.optional.bytes)}) · ${ready.clientOnly.toLocaleString()} client-only`
                : state.status === 'cancelled'
                  ? 'Preview cancelled.'
                  : null}
          </p>
          {error ? (
            <p role="alert" id={dismiss ? description : undefined} className="text-danger">
              {error.message}
            </p>
          ) : null}
          {!ready && !pending && !dismiss ? (
            <p id={description}>Optional {formatBytes(input.size)} archive download.</p>
          ) : null}
        </div>
      </div>
      {ready ? <Contents preview={ready} /> : null}
    </div>
  );
}
