import { useId, useState } from 'react';
import { ChevronRight } from 'pixelarticons/react/ChevronRight.js';
import {
  modpackDetailSchema,
  type ModpackDetail,
  type ModpackVersion,
  type ModpackReleaseNote,
} from '@platter/shared';
import { Field, FieldHelper, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';

type Row = { version: ModpackVersion; note: ModpackReleaseNote };
const GROUP_SIZE = 5;

// Only the registry can order close timestamps reliably or count stable releases
// outside our window. An old or mismatched response still allows the official link.
export function releaseHistory(detail: ModpackDetail | null, target: ModpackVersion | null) {
  if (!detail?.releaseNotes || !target) return null;
  const notes = modpackDetailSchema.shape.releaseNotes.safeParse(detail.releaseNotes).data;
  if (
    !notes ||
    new Set(notes.map((note) => note.id)).size !== notes.length ||
    notes.length !== detail.versions.length ||
    notes.some((note, i) => detail.versions[i]?.id !== note.id)
  )
    return null;
  const selected = notes.find((note) => note.id === target.id);
  if (!selected) return null;
  const skipped = detail.current ? (selected.intervening ?? 0) : 0;
  const earlier: Row[] = [];
  for (const [i, note] of notes.entries()) {
    const version = detail.versions[i];
    if (
      version?.versionType === 'release' &&
      version.id !== detail.current?.id &&
      note.intervening !== null &&
      note.intervening < skipped
    )
      earlier.push({ version, note });
  }
  if (earlier.length > skipped) return null;
  earlier.sort(
    (a, b) => a.note.intervening! - b.note.intervening! || (a.note.id < b.note.id ? -1 : 1),
  );
  return {
    skipped,
    omitted: skipped - earlier.length,
    rows: [...earlier, { version: target, note: selected }],
  };
}

export function skipWarning(count: number) {
  return `This change skips ${count} stable ${count === 1 ? 'release' : 'releases'}.`;
}

function ReleaseText({ note }: { note: ModpackReleaseNote }) {
  if (!note.text)
    return (
      <p>{note.truncated ? 'Notes omitted from this preview.' : 'No release notes provided.'}</p>
    );
  return (
    <>
      <p dir="auto" className="whitespace-pre-wrap text-label">
        {note.text}
      </p>
      {note.truncated ? <p>Preview shortened. Read the full notes on Modrinth.</p> : null}
    </>
  );
}

export function PackReleaseNotes({
  history,
  projectId,
}: {
  history: NonNullable<ReturnType<typeof releaseHistory>>;
  projectId: string;
}) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState(0);
  const panel = useId();
  const { rows, skipped, omitted } = history;
  const end = Math.min(start + GROUP_SIZE, rows.length);
  return (
    <div className="flex min-w-0 max-w-prose flex-col gap-2 text-subhead text-label-secondary wrap-anywhere">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panel}
          className="flex min-h-11 min-w-0 scroll-my-2 items-center gap-1 rounded-sm text-left font-medium text-label focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          onClick={() => setOpen((value) => !value)}
        >
          <ChevronRight aria-hidden className={`size-4 shrink-0 ${open ? 'rotate-90' : ''}`} />{' '}
          Release notes
        </button>
        {skipped > 0 ? <p>{skipWarning(skipped)}</p> : null}
      </div>
      <div id={panel} hidden={!open}>
        {open ? (
          <div className="flex min-w-0 flex-col gap-2">
            {omitted > 0 ? (
              <p>
                {omitted} skipped {omitted === 1 ? 'release is' : 'releases are'} missing from this
                list. Check the pack’s version history on Modrinth before updating.
              </p>
            ) : null}
            {rows.length > GROUP_SIZE ? (
              <Field className="max-w-sm">
                <FieldLabel>Releases shown</FieldLabel>
                <NativeSelect
                  className="w-full [&>select]:h-11 [&>select]:scroll-my-2"
                  value={start}
                  onChange={(event) => setStart(Number(event.target.value))}
                >
                  {Array.from({ length: Math.ceil(rows.length / GROUP_SIZE) }, (_, i) => {
                    const from = i * GROUP_SIZE;
                    const to = Math.min(from + GROUP_SIZE, rows.length);
                    return (
                      <NativeSelectOption key={from} value={from}>
                        {from + 1 === to ? to : `${from + 1}–${to}`}
                      </NativeSelectOption>
                    );
                  })}
                </NativeSelect>
                <FieldHelper className="text-label-secondary">
                  {rows.length} releases listed. The target is last.
                </FieldHelper>
              </Field>
            ) : null}
            <div
              key={start}
              role="region"
              aria-label={`Release notes, ${start + 1} to ${end} of ${rows.length}`}
              tabIndex={0}
              className="max-h-[min(55dvh,28rem)] scroll-my-2 overflow-y-auto rounded-lg border border-separator px-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <ol className="divide-y divide-separator" start={start + 1}>
                {rows.slice(start, end).map(({ version, note }, i) => (
                  <li key={version.id} className="flex flex-col gap-2 py-3">
                    <a
                      className="inline-flex min-h-11 items-center self-start text-label underline underline-offset-4"
                      href={`https://modrinth.com/modpack/${projectId}/version/${note.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>
                        {start + i === rows.length - 1 ? 'Target' : 'Stable'} ·{' '}
                        <bdi>{version.versionNumber}</bdi> · ID {note.id}
                      </span>
                    </a>
                    <ReleaseText note={note} />
                  </li>
                ))}
              </ol>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
