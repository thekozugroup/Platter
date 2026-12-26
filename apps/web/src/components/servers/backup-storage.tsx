import { useLayoutEffect, useId, useRef, useState } from 'react';
import { backupStorageSchema, formatCount, type Backup, type BackupStorage } from '@platter/shared';
import { canVerify } from '@/hooks/use-backup-verification';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api-client.js';

type Issue = BackupStorage['issues'][number];
type Check =
  | { state: 'idle' | 'checking' }
  | { state: 'error'; message: string }
  | { state: 'done'; report: BackupStorage };

const issueLabels: Record<Issue['reason'], string> = {
  missing: 'Archive missing',
  size_mismatch: 'Size differs from the backup record',
  unsafe: 'Cannot safely open this entry',
  partial: 'Unfinished archive',
  unconfirmed: 'Archive for a failed backup',
  untracked: 'File with no backup record',
};

const action = 'h-auto min-h-11 max-w-full px-4 py-2 text-subhead whitespace-normal wrap-anywhere';

function problem(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'You no longer have permission to check these backups.';
    if (error.status === 409)
      return 'Storage is busy or the backups changed. Wait for active jobs to finish, then check again.';
    if (error.status === 429) return 'Too many checks. Wait a minute before trying again.';
  }
  return 'Could not check storage. Try again or ask your host to check the backup directory.';
}

function summary(report: BackupStorage) {
  const count = report.issues.length;
  const issues = formatCount(count, 'issue');
  if (!report.complete) return count ? `Incomplete check · ${issues} shown` : 'Incomplete check';
  return count ? `${issues} found` : 'No storage issues found';
}

function Details({ report, rows }: { report: BackupStorage; rows: Backup[] }) {
  const names = new Map(rows.map(({ id, name }) => [id, name]));
  const { issues, checkedBackups, recognizedFiles } = report;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-subhead">
      <p className="text-label-secondary">
        <time dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString()}</time>
        {' · '}
        {formatCount(checkedBackups, 'completed backup')} checked
        {' · '}
        {report.complete ? '' : 'at least '}
        {formatCount(recognizedFiles, 'file')} found
      </p>
      {!report.complete ? (
        <p>
          The directory changed or the check reached its limit. Other issues may be missing from
          this report.
        </p>
      ) : null}
      {issues.length ? (
        <ul
          aria-label="Storage issues"
          className="max-h-[min(45dvh,20rem)] min-w-0 scroll-my-2 divide-y divide-separator overflow-y-auto overscroll-contain border-y border-separator focus-visible:outline-2 focus-visible:outline-ring"
          tabIndex={0}
        >
          {issues.map((issue, index) => (
            <li key={`${issue.backupId}-${issue.file}-${issue.reason}-${index}`} className="py-3">
              <p className="font-medium">{issueLabels[issue.reason]}</p>
              {names.has(issue.backupId) ? (
                <p>
                  <bdi>{names.get(issue.backupId)}</bdi>
                </p>
              ) : null}
              <p>
                <bdi dir="ltr" className="font-mono text-caption text-label-secondary">
                  {issue.backupId}.tar.gz{issue.file === 'partial' ? '.part' : ''}
                </bdi>
              </p>
              {issue.sizeBytes !== null ? (
                <p>
                  {formatCount(issue.sizeBytes, 'byte')}
                  {issue.reason === 'size_mismatch' && issue.expectedSizeBytes !== null
                    ? ` · expected ${formatCount(issue.expectedSizeBytes, 'byte')}`
                    : ''}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {issues.length || !report.complete ? (
        <p className="max-w-prose">
          Ask your host to review the backup directory before deleting or restoring anything. This
          check leaves every file in place.
        </p>
      ) : null}
      {rows.some(canVerify) ? (
        <p className="max-w-prose text-label-secondary">
          To check the contents of a backup, open its menu and choose Verify archive.
        </p>
      ) : null}
    </div>
  );
}

type Props = {
  serverId: string;
  rows: Backup[];
  busy: boolean;
  heading: React.RefObject<HTMLHeadingElement | null>;
};

export function BackupStorageCheck({ serverId, rows, busy, heading }: Props) {
  const button = useRef<HTMLButtonElement>(null);
  // An old result belongs only to this server and this list of archives.
  // A rename or lock toggle can retain the scan. A replaced file cannot.
  const version = JSON.stringify([
    serverId,
    busy,
    rows.map((row) => [row.id, row.status, row.sizeBytes, row.checksum]),
  ]);
  return (
    <StorageCheck
      key={version}
      serverId={serverId}
      rows={rows}
      busy={busy}
      heading={heading}
      button={button}
    />
  );
}

// Resolve the new trigger after a list refresh. Retaining the old DOM
// nodes here would try to focus a detached button after a backup rotates.
function focusAfterRefresh(
  button: React.RefObject<HTMLButtonElement | null>,
  heading: React.RefObject<HTMLHeadingElement | null>,
) {
  if (document.activeElement !== document.body) return;
  const trigger = button.current;
  if (trigger && !trigger.disabled) trigger.focus();
  else heading.current?.focus();
}

function StorageCheck({
  serverId,
  rows,
  busy,
  heading,
  button,
}: Props & { button: React.RefObject<HTMLButtonElement | null> }) {
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const active = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const hint = useId();
  const checking = check.state === 'checking';

  useLayoutEffect(() => {
    const node = panel.current;
    return () => {
      active.current?.abort();
      // The list can change under a focused report. Restore focus only if
      // removal actually left it on the document, never across a page change.
      if (node?.contains(document.activeElement))
        requestAnimationFrame(() => focusAfterRefresh(button, heading));
    };
  }, [button, heading]);

  useLayoutEffect(() => {
    if (check.state !== 'done' && check.state !== 'error') return;
    const trigger = button.current;
    if (!trigger || !panel.current?.contains(document.activeElement)) return;
    const bounds = trigger.getBoundingClientRect();
    // Leave the operator where they went while waiting. When still here,
    // respect the page's scroll padding above the floating phone navigation.
    if (bounds.bottom > 0 && bounds.top < window.innerHeight)
      panel.current.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [button, check.state]);

  const run = async () => {
    if (busy || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setCheck({ state: 'checking' });
    try {
      const raw = await api.get<unknown>(`/servers/${serverId}/backups/storage`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (controller.signal.aborted) return;
      const result = backupStorageSchema.safeParse(raw);
      setCheck(
        result.success
          ? { state: 'done', report: result.data }
          : {
              state: 'error',
              message: 'The server returned an invalid storage report. Try again.',
            },
      );
    } catch (error) {
      if (!controller.signal.aborted) setCheck({ state: 'error', message: problem(error) });
    } finally {
      if (active.current === controller) active.current = null;
    }
  };

  const close = () => {
    active.current?.abort();
    active.current = null;
    setCheck({ state: 'idle' });
    button.current?.focus();
  };

  return (
    <div ref={panel} className="flex min-w-0 flex-col gap-2 wrap-anywhere">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          ref={button}
          variant="outline"
          className={action}
          disabled={busy}
          isLoading={checking}
          aria-describedby={check.state === 'idle' ? hint : undefined}
          onClick={() => void run()}
        >
          Check storage
        </Button>
        {check.state === 'idle' ? (
          <p id={hint} className="max-w-prose text-subhead text-label-secondary">
            {busy
              ? 'Wait for the current backup operation to finish.'
              : 'Check for missing files and unexpected sizes without opening archives.'}
          </p>
        ) : (
          <Button variant="ghost" className={action} onClick={close}>
            {checking ? 'Cancel check' : 'Hide report'}
          </Button>
        )}
      </div>
      <p
        role="status"
        aria-atomic="true"
        className="text-subhead font-medium empty:sr-only wrap-anywhere"
      >
        {checking ? 'Checking backup storage…' : null}
        {check.state === 'done' ? summary(check.report) : null}
        {check.state === 'error' ? check.message : null}
      </p>
      {check.state === 'done' ? <Details report={check.report} rows={rows} /> : null}
    </div>
  );
}
