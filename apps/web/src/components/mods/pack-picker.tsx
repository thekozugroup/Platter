import { useEffect, useId, useRef, useState } from 'react';
import { parseModrinthReference, type ModpackDetail } from '@platter/shared';
import { ChevronRight } from 'pixelarticons/react/ChevronRight.js';
import { Search } from 'pixelarticons/react/Search.js';
import { ErrorState } from '@/components/common/error-state';
import { PageAction } from '@/components/layout/page-header';
import { ModIcon } from '@/components/mods/mod-card';
import { PackPreview } from '@/components/mods/pack-preview';
import { PackVersion, packTarget, type PackTarget } from '@/components/mods/pack-version';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useChooseModpack, useDebouncedValue, useModpackSearch } from '@/hooks';

export interface PackChoice {
  detail: ModpackDetail;
  target: PackTarget;
  missingVersion?: string;
}

// Never forward a pasted URL (or its query string) to either registry endpoint.
function parseInput(input: string) {
  if (!/[:/]/.test(input)) {
    const direct = parseModrinthReference(input);
    return { project: direct?.ref, search: input.length <= 120, version: undefined };
  }
  const link = parseModrinthReference(input.includes('://') ? input : `https://${input}`);
  return link ? { project: link.ref, version: link.version, search: false } : null;
}

function initialChoice(detail: ModpackDetail, requested?: string): PackChoice {
  const { versions } = detail;
  if (!requested)
    return {
      detail,
      target: packTarget(versions.find((v) => v.versionType === 'release') ?? null),
    };
  const byId = versions.find((v) => v.id === requested);
  const byNumber = versions.filter((v) => v.versionNumber === requested);
  const selected = byId ?? (byNumber.length === 1 ? byNumber[0] : null);
  return {
    detail,
    target: packTarget(selected ?? null),
    missingVersion: selected ? undefined : requested,
  };
}

export function PackPicker({
  choice,
  javaVersion,
  memoryHint,
  onChange,
  error,
}: {
  choice: PackChoice | null;
  javaVersion?: string;
  memoryHint?: string;
  onChange: (choice: PackChoice | null) => void;
  error?: string;
}) {
  const [term, setTerm] = useState('');
  const input = term.trim();
  const ref = parseInput(input);
  const invalid = !ref
    ? 'Use a modrinth.com/modpack link, project ID or name.'
    : !ref.project && !ref.search
      ? 'Shorten the search to 120 characters.'
      : null;
  const debounced = useDebouncedValue(ref?.search ? input : '', 350);
  const searching = !choice && !!ref?.search;
  const projectRef = ref?.project;
  const results = useModpackSearch(debounced, searching && debounced === input);
  const loading = results.isPending || debounced !== input;
  const hits = Array.from(
    new Map(
      results.data?.pages.flatMap((page) => page.hits.map((pack) => [pack.id, pack] as const)),
    ).values(),
  );
  const choose = useChooseModpack();
  const resultsId = useId();
  const searchBox = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAfterChoice = useRef(false);
  useEffect(() => {
    if (!focusAfterChoice.current) return;
    focusAfterChoice.current = false;
    (choice ? heading.current : searchBox.current)?.focus();
  }, [choice]);

  function select(project: string) {
    if (choose.isPending) return;
    choose.mutate(
      { project, requestedVersion: ref?.version },
      {
        onSuccess(detail) {
          focusAfterChoice.current = true;
          onChange(initialChoice(detail, ref?.version));
        },
      },
    );
  }

  if (choice) {
    const {
      detail: { project, versions },
      target,
      missingVersion,
    } = choice;
    return (
      <section className="flex min-w-0 flex-col gap-4 wrap-anywhere" aria-label="Modrinth pack">
        <div className="flex max-w-2xl flex-wrap items-center gap-4">
          <ModIcon iconUrl={project.iconUrl} size="lg" title={project.title} />
          <div className="min-w-0 flex-1 basis-40">
            <h3
              className="font-sans text-title-3 font-semibold text-label"
              tabIndex={-1}
              ref={heading}
            >
              {project.title}
            </h3>
            <a
              className="inline-flex min-h-11 items-center text-subhead text-label-secondary underline underline-offset-4"
              href={project.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              View on Modrinth
            </a>
          </div>
          <PageAction
            variant="outline"
            className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
            onClick={() => {
              focusAfterChoice.current = true;
              choose.reset();
              onChange(null);
            }}
          >
            Change pack
          </PageAction>
        </div>
        <p className="max-w-prose text-subhead text-label-secondary">{project.description}</p>
        {versions.length === 0 ? (
          <p role="status">No server versions are available. Choose another pack.</p>
        ) : (
          <>
            {missingVersion ? (
              <p role="alert">
                Could not match “{missingVersion}” to a single version. Choose a version below.
              </p>
            ) : null}
            <PackVersion
              label="Pack version"
              javaVersion={javaVersion}
              memoryHint={memoryHint}
              projectTitle={project.title}
              versions={versions}
              target={target}
              onChange={(next) => onChange({ detail: choice.detail, target: next })}
            />
            <PackPreview projectId={project.id} target={target} />
            <p className="max-w-prose text-subhead text-label-secondary">
              Players should use the same pack version. The server keeps this version until you
              change it in Mods.
            </p>
          </>
        )}
        {error ? (
          <p className="text-subhead text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </section>
    );
  }

  return (
    <section className="flex min-w-0 flex-col gap-4 wrap-anywhere" aria-label="Modrinth pack">
      <div className="flex flex-wrap items-start gap-3">
        <Field className="max-w-xl min-w-0 basis-72 grow" invalid={!!invalid}>
          <FieldLabel>Search Modrinth packs</FieldLabel>
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-label-secondary"
            />
            <Input
              ref={searchBox}
              aria-controls={resultsId}
              className="h-11 ps-9 placeholder:text-label-secondary focus-visible:ring-ring/72"
              autoComplete="off"
              maxLength={512}
              type="search"
              placeholder="Pack name, link or ID"
              value={term}
              onChange={(event) => {
                choose.reset();
                setTerm(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (ref?.project && !ref.search) select(ref.project);
              }}
            />
          </div>
          <FieldError>{invalid}</FieldError>
          <FieldHelper className="text-label-secondary">
            Choose a pack with server support or paste its Modrinth link.
          </FieldHelper>
        </Field>
        {projectRef ? (
          <PageAction
            variant="outline"
            className="h-auto min-h-11 max-w-full py-2 whitespace-normal sm:mt-6"
            disabled={choose.isPending}
            isLoading={choose.isPending && choose.variables?.project === projectRef}
            onClick={() => select(projectRef)}
          >
            {ref?.search ? 'Open by ID or slug' : 'Open pack link'}
          </PageAction>
        ) : null}
      </div>
      {choose.isError ? (
        <ErrorState
          variant="inline"
          title="Could not open this pack"
          error={choose.error}
          recovery="Check the project link or choose another pack."
          onRetry={() => select(choose.variables.project)}
        />
      ) : null}
      <div id={resultsId} className="flex flex-col gap-4">
        <p role="status" className="sr-only">
          {choose.isPending
            ? 'Loading pack versions.'
            : searching
              ? loading
                ? 'Searching Modrinth.'
                : `${hits.length} packs shown.`
              : null}
        </p>
        {searching ? (
          loading ? (
            <div aria-hidden className="grid gap-3 sm:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-24 animate-none" />
              ))}
            </div>
          ) : results.isError && !results.isFetchNextPageError ? (
            <ErrorState
              variant="inline"
              title="Could not search Modrinth"
              recovery="Try again in a moment or paste a Modrinth pack link."
              error={results.error}
              onRetry={() => void results.refetch()}
            />
          ) : (
            <>
              {hits.length === 0 ? (
                <p className="text-subhead text-label-secondary">
                  No matches. Try another name or paste a Modrinth pack link.
                </p>
              ) : (
                <ul className="grid gap-3 sm:grid-cols-2">
                  {hits.map((pack) => (
                    <li key={pack.id} className="min-w-0">
                      <Button
                        variant="ghost"
                        aria-describedby={`${resultsId}-${pack.id}`}
                        disabled={choose.isPending}
                        className="h-full w-full items-start justify-start gap-3 rounded-md border-separator-strong p-4 text-start whitespace-normal transition-colors hover:bg-surface-hover"
                        onClick={() => select(pack.id)}
                      >
                        <ModIcon iconUrl={pack.iconUrl} title={pack.title} />
                        <span className="flex min-w-0 flex-1 flex-col gap-1">
                          <span className="text-body font-semibold text-label">
                            <span className="sr-only">Choose</span> {pack.title}
                          </span>
                          <span
                            id={`${resultsId}-${pack.id}`}
                            className="flex flex-col gap-1 font-normal text-label-secondary"
                            aria-hidden
                          >
                            <span className="sr-only">{pack.slug}.</span>{' '}
                            <span className="line-clamp-2 text-subhead">{pack.description}</span>{' '}
                            <span className="text-caption tabular">
                              {choose.isPending && choose.variables?.project === pack.id
                                ? 'Loading versions…'
                                : `${pack.downloads.toLocaleString()} downloads`}
                            </span>
                          </span>
                        </span>
                        <ChevronRight
                          className="mt-1 size-4 shrink-0 text-label-secondary"
                          aria-hidden
                        />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {results.isFetchNextPageError ? (
                <p role="alert">Could not load more packs. Try again in a moment.</p>
              ) : null}
              {results.hasNextPage ? (
                <PageAction
                  className="self-start"
                  variant="outline"
                  disabled={results.isFetchingNextPage}
                  isLoading={results.isFetchingNextPage}
                  onClick={() => void results.fetchNextPage()}
                >
                  Show more packs
                </PageAction>
              ) : null}
            </>
          )
        ) : null}
      </div>
    </section>
  );
}
