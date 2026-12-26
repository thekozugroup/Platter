import { SegmentGroupLabel } from '@ark-ui/react/segment-group';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  SERVER_STATUSES,
  formatMegabytes,
  type BlueprintSummary,
  type Paginated,
  type ServerSummary,
} from '@platter/shared';
import { Grid3x3 } from 'pixelarticons/react/Grid3x3.js';
import { ListBox } from 'pixelarticons/react/ListBox.js';
import { Plus } from 'pixelarticons/react/Plus.js';
import { Search } from 'pixelarticons/react/Search.js';
import { Server } from 'pixelarticons/react/Server.js';
import { connectAddress } from '@/components/common/connect-address';
import { EmptyState } from '@/components/common/empty-state';
import { ErrorState } from '@/components/common/error-state';
import { PackWatchList } from '@/components/servers/pack-watch-list';
import { PackChecks } from '@/components/servers/pack-checks';
import { ServerMark } from '@/components/servers/server-mark';
import { SERVER_STATUS_LABELS, StatusPill } from '@/components/common/status-pill';
import { PageAction, PageBody, PageHeader } from '@/components/layout/page-header';
import { useBlueprintIndex } from '@/components/servers/blueprint-picker';
import { PowerControls } from '@/components/servers/power-controls';
import {
  ServerCard,
  ServerCardSkeleton,
  blueprintSubtitle,
  cardSurface,
  serverGrid,
} from '@/components/servers/server-card';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  Pagination,
  PaginationItems,
  PaginationNext,
  PaginationPrevious,
} from '@/components/ui/pagination';
import {
  SegmentGroup,
  SegmentGroupItem,
  SegmentGroupItemText,
} from '@/components/ui/segment-group';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';
import { cn } from '@/lib/utils';

// Filtered views are shareable URLs. The choice of grid or list is local.
const VIEW_STORAGE_KEY = 'platter.servers.view';
const PER_PAGE = 24;
const SEARCH_DEBOUNCE_MS = 300;

type ViewMode = 'grid' | 'list';

const SORT_CHOICES = [
  { value: 'name:asc', label: 'Name, A to Z' },
  { value: 'name:desc', label: 'Name, Z to A' },
  { value: 'createdAt:desc', label: 'Newest first' },
  { value: 'createdAt:asc', label: 'Oldest first' },
  { value: 'status:asc', label: 'Status' },
] as const;

const DEFAULT_SORT = 'name:asc';

function readStoredView(): ViewMode {
  try {
    return localStorage.getItem(VIEW_STORAGE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    // Private browsing can throw on storage. A default view is a fine answer.
    return 'grid';
  }
}

// ---------------------------------------------------------------------------------------

/**
 * A row in the list view.
 *
 * The whole row is deliberately *not* a link: it carries power buttons, and a button inside an
 * anchor is invalid markup that behaves differently in every browser. The name is the link; the
 * row is a container.
 */
function ServerRow({
  server,
  subtitle,
  blueprint,
}: {
  server: ServerSummary;
  subtitle: string;
  /*
   * The blueprint itself, not three fields off it. Unpacked, this row took the monogram and
   * the hue and left the glyph behind, so the same server wore a pixel mark in the grid and
   * two letters in the list — the one view where they sit a tab apart.
   */
  blueprint: BlueprintSummary | undefined;
}) {
  return (
    <li className={cn(cardSurface, 'min-w-0 p-4 px-[min(1rem,7%)]')}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <ServerMark
          blueprint={blueprint}
          blueprintKey={server.blueprintKey}
          serverId={server.id}
          serverName={server.name}
          modpackSource={server.modpackSource}
          size="md"
        />

        <div className="min-w-0 flex-1 basis-48">
          <h3 className="font-sans text-body font-semibold tracking-title text-label">
            <Link
              className="rounded-xs wrap-anywhere underline-offset-4 hover:underline"
              to={`/servers/${server.id}`}
            >
              {server.name}
            </Link>
          </h3>
          <p className="mt-0.5 line-clamp-2 wrap-anywhere text-footnote text-label-secondary">
            {subtitle}
          </p>
        </div>

        <div className="flex min-w-0 basis-56 flex-col gap-0.5">
          <code className="wrap-anywhere font-mono text-caption text-label-secondary">
            {server.bedrockIssue
              ? 'Check Bedrock setup'
              : (connectAddress(server) ?? 'Address assigned during install')}
          </code>
          <span className="tabular wrap-anywhere font-mono text-caption text-label-secondary">
            {formatMegabytes(server.memoryMb)}
            {server.playersOnline !== null && server.playersMax !== null
              ? ` · ${server.playersOnline}/${server.playersMax} online`
              : ''}
          </span>
        </div>

        <StatusPill
          className="h-auto min-h-6 max-w-full py-0.5 whitespace-normal wrap-anywhere"
          status={server.status}
        />

        <PowerControls dense server={server} showKill={false} />
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------------------

export function ServersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const blueprints = useBlueprintIndex();

  const urlSearch = searchParams.get('q') ?? '';
  const statusFilter = SERVER_STATUSES.find((value) => value === searchParams.get('status')) ?? '';
  const sortChoice =
    SORT_CHOICES.find(({ value }) => value === searchParams.get('sort'))?.value ?? DEFAULT_SORT;
  const requested = Number(searchParams.get('page'));
  const page =
    requested >= 1 && Number.isSafeInteger(requested * PER_PAGE) && Number.isInteger(requested)
      ? requested
      : 1;

  const [view, setView] = useState<ViewMode>(readStoredView);
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState({ source: urlSearch, value: urlSearch });
  // Reconcile navigation during render so no timer can write an abandoned
  // draft into a new URL. The input stays mounted and keeps keyboard focus.
  if (search.source !== urlSearch) setSearch({ source: urlSearch, value: urlSearch });
  const editing = search.value !== urlSearch;

  /** Writes a filter into the URL, always resetting to page one — page 7 of a new filter is
   *  almost never a page that exists. */
  const updateParams = useCallback(
    (changes: Record<string, string>) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          for (const [key, value] of Object.entries(changes)) {
            if (value === '') next.delete(key);
            else next.set(key, value);
          }
          if (!('page' in changes)) next.delete('page');
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  useEffect(() => {
    if (!editing) return;
    const timer = setTimeout(() => updateParams({ q: search.value }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [editing, search.value, updateParams]);

  const [sortField = 'name', sortOrder = 'asc'] = sortChoice.split(':');

  const params = useMemo(
    () => ({
      page,
      perPage: PER_PAGE,
      sort: sortField,
      order: sortOrder,
      ...(urlSearch ? { search: urlSearch } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
    }),
    [page, sortField, sortOrder, urlSearch, statusFilter],
  );

  const servers = useQuery({
    queryKey: queryKeys.servers.list(params),
    queryFn: ({ signal }) =>
      api.get<Paginated<ServerSummary>>('/servers', { query: params, signal }),
    // Matches the sidebar's cadence: fast enough that a status change surfaces, slow enough
    // that a screen left open on a second monitor is not a poll storm.
    refetchInterval: 10_000,
  });

  const filtered = urlSearch !== '' || statusFilter !== '';
  const rows = servers.data?.data ?? [];
  const total = servers.data?.meta.total ?? 0;
  const totalPages = Math.max(1, servers.data?.meta.totalPages ?? 1);
  // A server may disappear between polls, or a saved page may no longer
  // exist. Wait for fresh metadata before moving a visitor to the last page.
  const outOfRange = servers.isSuccess && page > totalPages;
  const busy = editing || servers.isPending || outOfRange;
  const ready = servers.isSuccess && !busy;
  useEffect(() => {
    if (outOfRange && !servers.isFetching && !editing)
      updateParams({ page: totalPages > 1 ? String(totalPages) : '' });
  }, [editing, outOfRange, servers.isFetching, totalPages, updateParams]);

  function chooseView(next: ViewMode) {
    setView(next);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // A view that forgets itself is a much smaller problem than a crash here.
    }
  }

  function clearFilters() {
    setSearch({ source: urlSearch, value: '' });
    updateParams({ q: '', status: '' });
    searchInput.current?.focus();
  }

  return (
    <>
      <PageHeader
        className="@container/servers"
        actions={
          <PageAction
            className="@max-[10rem]/servers:px-2 @max-[10rem]/servers:[&_svg]:hidden"
            to="/servers/new"
          >
            <Plus aria-hidden />
            New server
          </PageAction>
        }
        title="Servers"
      >
        <div className="@container/filters flex flex-wrap items-end gap-3">
          <Field className="min-w-[min(14rem,100%)] max-w-xs flex-1">
            <FieldLabel>Search</FieldLabel>
            <div className="relative">
              <Search
                aria-hidden
                className="pointer-events-none absolute inset-s-3 top-1/2 size-4 -translate-y-1/2 text-label-tertiary"
              />
              <Input
                autoComplete="off"
                className="h-11 ps-9"
                maxLength={120}
                name="server-search"
                onChange={(event) => setSearch({ source: urlSearch, value: event.target.value })}
                ref={searchInput}
                placeholder="Name or address"
                type="search"
                value={search.value}
              />
            </div>
          </Field>

          <Field className="w-auto max-w-full">
            <FieldLabel>Status</FieldLabel>
            {/*
              `NativeSelect` styles its wrapper, not the `<select>`, and its largest size stops
              at 36px. The child selector is the only way to reach the real control without
              editing a Shark component, and 44px is not negotiable.
            */}
            <NativeSelect
              className="w-44 max-w-full [&>select]:h-11"
              onChange={(event) => updateParams({ status: event.target.value })}
              size="lg"
              value={statusFilter}
            >
              <NativeSelectOption value="">Any status</NativeSelectOption>
              {SERVER_STATUSES.map((status) => (
                <NativeSelectOption key={status} value={status}>
                  {SERVER_STATUS_LABELS[status]}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>

          <Field className="w-auto max-w-full">
            <FieldLabel>Sort</FieldLabel>
            <NativeSelect
              className="w-44 max-w-full [&>select]:h-11"
              onChange={(event) => updateParams({ sort: event.target.value })}
              size="lg"
              value={sortChoice}
            >
              {SORT_CHOICES.map((choice) => (
                <NativeSelectOption key={choice.value} value={choice.value}>
                  {choice.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>

          {filtered || editing ? (
            <Button
              className="h-11 rounded-button px-4 text-subhead font-medium"
              onClick={clearFilters}
              variant="ghost"
            >
              Clear filters
            </Button>
          ) : null}
          <SegmentGroup
            className="ms-auto max-w-full rounded-md"
            onValueChange={({ value: next }) => chooseView(next === 'list' ? 'list' : 'grid')}
            value={view}
          >
            <SegmentGroupLabel className="sr-only">View</SegmentGroupLabel>
            <SegmentGroupItem
              className="flex h-11 items-center gap-2 rounded-md px-4 text-subhead @max-[14rem]/filters:px-1"
              value="grid"
            >
              <Grid3x3 aria-hidden className="relative z-1 size-4 @max-[14rem]/filters:hidden" />
              <SegmentGroupItemText>Grid</SegmentGroupItemText>
            </SegmentGroupItem>
            <SegmentGroupItem
              className="flex h-11 items-center gap-2 rounded-md px-4 text-subhead @max-[14rem]/filters:px-1"
              value="list"
            >
              <ListBox aria-hidden className="relative z-1 size-4 @max-[14rem]/filters:hidden" />
              <SegmentGroupItemText>List</SegmentGroupItemText>
            </SegmentGroupItem>
          </SegmentGroup>
        </div>
      </PageHeader>

      <PageBody>
        {busy ? (
          <div aria-busy="true" className={view === 'grid' ? serverGrid : 'flex flex-col gap-3'}>
            {[0, 1, 2, 3].map((index) =>
              view === 'grid' ? (
                <ServerCardSkeleton key={index} />
              ) : (
                <Skeleton className="h-24 rounded-md" key={index} />
              ),
            )}
            <span aria-live="polite" className="sr-only" role="status">
              Loading your servers
            </span>
          </div>
        ) : null}

        {!busy && servers.isError ? (
          <ErrorState
            error={servers.error}
            isRetrying={servers.isFetching}
            onRetry={() => void servers.refetch()}
            title="Could not load servers"
          />
        ) : null}

        {ready && rows.length === 0 && filtered ? (
          <EmptyState
            action={{ label: 'Clear the filters', onClick: clearFilters }}
            className="px-0"
            size="sm"
            description="Try another name, address or status."
            title="No matching servers"
          />
        ) : null}

        {ready && rows.length === 0 && !filtered ? (
          <EmptyState
            action={{ label: 'Create your first server', to: '/servers/new' }}
            className="px-0"
            description="Each server has its own files, backups and console."
            icon={<Server />}
            secondaryAction={{ label: 'Back to the dashboard', to: '/' }}
            title="No servers yet"
          />
        ) : null}

        {ready && rows.length > 0 ? (
          <div className="flex flex-col gap-6">
            <h2 className="font-sans text-caption font-normal text-label-secondary">
              <span aria-live="polite" role="status">
                {`${total} server${total === 1 ? '' : 's'}`}
                {filtered ? ' matching your filters' : ''}
                {totalPages > 1 ? ` · page ${page} of ${totalPages}` : ''}
              </span>
            </h2>

            <PackChecks servers={rows} />
            <PackWatchList servers={rows} />

            {view === 'grid' ? (
              <div className={serverGrid}>
                {rows.map((server) => (
                  <ServerCard
                    blueprint={blueprints.get(server.blueprintKey)}
                    key={server.id}
                    server={server}
                  />
                ))}
              </div>
            ) : (
              <ul className="flex flex-col gap-3">
                {rows.map((server) => {
                  const blueprint = blueprints.get(server.blueprintKey);
                  return (
                    <ServerRow
                      blueprint={blueprint}
                      key={server.id}
                      server={server}
                      subtitle={blueprintSubtitle(server.blueprintKey, blueprint)}
                    />
                  );
                })}
              </ul>
            )}

            {totalPages > 1 ? (
              <Pagination
                // Shark's pagination buttons are 32px. Reaching them through their data-slots
                // is what brings every one of them to the 44px minimum.
                className={cn(
                  '@container/pages flex-wrap pt-2',
                  '@max-[36rem]/pages:[&_[data-slot=pagination-item]]:hidden',
                  '@max-[36rem]/pages:[&_[data-slot=pagination-ellipsis]]:hidden',
                  '[&_[data-slot=pagination-item]]:size-11',
                  '[&_[data-slot=pagination-previous]]:h-11 [&_[data-slot=pagination-previous]]:px-4',
                  '[&_[data-slot=pagination-next]]:h-11 [&_[data-slot=pagination-next]]:px-4',
                  '[&_[data-slot=pagination-ellipsis]]:h-11',
                )}
                count={total}
                onPageChange={({ page: next }) => updateParams({ page: String(next) })}
                page={page}
                pageSize={PER_PAGE}
              >
                <PaginationPrevious />
                <PaginationItems />
                <PaginationNext />
              </Pagination>
            ) : null}
          </div>
        ) : null}
      </PageBody>
    </>
  );
}
