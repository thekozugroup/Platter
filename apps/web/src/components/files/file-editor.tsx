import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBeforeUnload, useBlocker, type BlockerFunction } from 'react-router';
import CodeMirror, { EditorView, type Extension } from '@uiw/react-codemirror';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { oneDark } from '@codemirror/theme-one-dark';
import { LIMITS, fileEntrySchema, formatBytes, type ReadFileResponse } from '@platter/shared';
import { Close } from 'pixelarticons/react/Close.js';
import { Save } from 'pixelarticons/react/Save.js';
import { ErrorState } from '@/components/common/error-state';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { useFileContent, useWriteFile } from '@/hooks';
import { ApiError, errorMessage } from '@/lib/api-client.js';
import { useTheme } from '@/lib/theme.js';
import { cn, copyToClipboard } from '@/lib/utils';

const ACTION =
  'min-h-11 h-auto max-w-full rounded-button px-4 py-2 text-subhead font-medium whitespace-normal wrap-anywhere';

/** `navigator.platform` is deprecated and lies under emulation; the UA string is what is left. */
function isApplePlatform(): boolean {
  return /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
}

/** Extra bytes a multi-byte character costs — the API measures the encoded body, not code units. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function languageFor(path: string): Extension[] {
  const lower = path.toLowerCase();
  if (lower.endsWith('.json') || lower.endsWith('.mcmeta') || lower.endsWith('.lock')) {
    return [json()];
  }
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return [yaml()];
  // Everything else — .properties, .txt, .log, .toml — reads fine as plain text, and a wrong
  // grammar highlights more confusingly than none at all.
  return [];
}

export interface FileEditorProps {
  serverId: string;
  /** Path relative to the volume root. */
  path: string;
  /** Called once it is safe to leave — the guard has already run. */
  onClose: () => void;
  canWrite: boolean;
  /** A file template owned by the blueprint is written again on every start. */
  replacedOnStart?: boolean;
  canEditSettings?: boolean;
  className?: string;
}

const replacementWarning = 'Platter replaces this file on every start.';
const digest = fileEntrySchema.shape.sha256.unwrap();
const maxBytes = LIMITS.maxFileEditBytes;

function readOnlyProblem(file: ReadFileResponse, path: string) {
  if (file.path !== path) return 'The path changed. Close this editor and open the file again.';
  if (file.truncated) return 'Only part of this file is shown. Download the full file to edit it.';
  if (file.sizeBytes > maxBytes || byteLength(file.content) > maxBytes)
    return `Files over ${formatBytes(maxBytes)} are read-only here. Download this file to edit it.`;
  if (file.editable === false || file.content.includes('\0'))
    return 'This is not editable UTF-8 text. Download the file to inspect it.';
  if (!digest.safeParse(file.sha256).success || file.editable !== true)
    return 'Platter could not verify this file’s revision. Reload it before editing.';
  return null;
}

// CodeMirror edits LF text. Keep the file's own line ending when writing back.
function documentFor(file: ReadFileResponse, path: string) {
  const separator = /\r\n?|\n/.exec(file.content)?.[0] ?? '\n';
  return {
    text: file.content.replace(/\r\n?/g, '\n'),
    // Only mixed endings need the old sequence. Keep homogeneous files on
    // the fast path for large configs.
    separator,
    mixed: /[\r\n]/.test(file.content.replaceAll(separator, '')) ? file.content : null,
    revision: file.sha256,
    problem: readOnlyProblem(file, path),
  };
}

export function FileEditor(props: FileEditorProps) {
  // A route can change server without changing the relative file path.
  return <EditorSession key={JSON.stringify([props.serverId, props.path])} {...props} />;
}

function EditorSession({
  serverId,
  path,
  onClose,
  canWrite,
  replacedOnStart,
  canEditSettings,
  className,
}: FileEditorProps) {
  const { resolved } = useTheme();
  const file = useFileContent(serverId, path);
  const write = useWriteFile(serverId);
  const [base, setBase] = useState<ReturnType<typeof documentFor> | null>(null);
  const [draft, setDraft] = useState('');
  const [generation, setGeneration] = useState(0);
  const [prompt, setPrompt] = useState<'close' | 'reload' | null>(null);
  const [reloading, setReloading] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const editor = useRef<EditorView | null>(null);
  const submitting = useRef<{ kind: 'save'; leave: boolean } | { kind: 'reload' } | null>(null);
  const bypass = useRef(false);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const latest = useRef('');
  const edit = useCallback((text: string) => {
    latest.current = text;
    setDraft(text);
  }, []);

  // Accept exactly one initial read. Invalidations and window focus must not
  // replace a draft or promote a revision the operator has never reviewed.
  useEffect(() => {
    if (base || !file.isSuccess || !file.isFetchedAfterMount || file.isFetching) return;
    const doc = documentFor(file.data, path);
    setBase(doc);
    edit(doc.text);
  }, [file.isSuccess, file.isFetchedAfterMount, file.isFetching, file.data, base, edit, path]);

  const dirty = !!base && base.text !== draft;
  const busy = write.isPending || reloading;
  const reason =
    base?.problem ??
    (!canWrite ? 'This server or your access is read-only. Ask the owner before editing.' : null);
  const encoded = useMemo(() => {
    if (!base) return draft;
    if (base.mixed) {
      const endings = base.mixed.matchAll(/\r\n?|\n/g);
      return draft.replaceAll('\n', () => endings.next().value?.[0] ?? base.separator);
    }
    return base.separator === '\n' ? draft : draft.replaceAll('\n', base.separator);
  }, [draft, base]);
  const oversized = encoded.length * 3 > maxBytes && byteLength(encoded) > maxBytes;
  const canSave = dirty && !reason && !oversized && !busy && !conflict && !!base?.revision;
  const guarded = dirty || busy;
  const blocker = useBlocker(
    useCallback<BlockerFunction>(
      ({ currentLocation, nextLocation }) =>
        !bypass.current &&
        guarded &&
        (currentLocation.pathname !== nextLocation.pathname ||
          currentLocation.search !== nextLocation.search),
      [guarded],
    ),
  );
  useBeforeUnload(
    useCallback(
      (event: BeforeUnloadEvent) => {
        if (guarded) event.preventDefault();
      },
      [guarded],
    ),
  );
  const blocked = blocker.state === 'blocked';
  // Back can arrive after the request starts. Use the current destination
  // when it completes, including a failed save that must keep the draft.
  const navigation = useRef<typeof blocker | null>(blocker);
  useEffect(() => {
    navigation.current = blocker;
  }, [blocker]);

  function dismiss() {
    setPrompt(null);
    // Keep editing cancels navigation, never a write already on the wire.
    // A late read must also stay out of the draft after cancellation.
    if (submitting.current?.kind === 'save') submitting.current.leave = false;
    if (submitting.current?.kind === 'reload') {
      submitting.current = null;
      setReloading(false);
    }
    if (navigation.current?.state === 'blocked') {
      navigation.current.reset();
      navigation.current = null;
    }
  }

  function leave() {
    setPrompt(null);
    if (navigation.current?.state === 'blocked') {
      navigation.current.proceed();
      return;
    }
    // Closing the editor removes ?file= from the current route. The discard
    // decision has already been made, so don't block that same change twice.
    bypass.current = true;
    try {
      onClose();
    } finally {
      bypass.current = false;
    }
  }

  function save(thenLeave = false) {
    if (!canSave || submitting.current || !base?.revision) return;
    const request = { kind: 'save' as const, leave: thenLeave };
    submitting.current = request;
    if (!thenLeave && document.activeElement?.matches(':focus-visible')) editor.current?.focus();
    setIssue(null);
    write.mutate(
      { path, content: encoded, ifSha256: base.revision },
      {
        onSuccess: (entry) => {
          if (entry.path !== path || !entry.editable || !digest.safeParse(entry.sha256).success) {
            setConflict(true);
            setIssue(
              'The save returned no usable revision. Keep a copy of your draft and reload before editing again.',
            );
            dismiss();
            return;
          }
          setBase({
            ...base,
            text: draft,
            mixed: base.mixed ? encoded : null,
            revision: entry.sha256,
          });
          const newer = latest.current !== draft;
          toast.create({
            title: newer
              ? 'Earlier changes saved. Your latest edits are still unsaved.'
              : `Saved ${fileName}`,
            type: 'success',
          });
          if (!newer && (request.leave || navigation.current?.state === 'blocked')) leave();
          else dismiss();
        },
        onError: (error) => {
          if (
            error instanceof ApiError &&
            (error.code === 'conflict' || error.code === 'not_found')
          ) {
            setConflict(true);
            setIssue(
              error.code === 'conflict'
                ? 'The file changed on the server.'
                : 'The server file was moved or deleted.',
            );
          } else setIssue(`Could not save the file. ${errorMessage(error)}`);
          dismiss();
        },
        onSettled: () => {
          submitting.current = null;
        },
      },
    );
  }

  async function reload() {
    if (busy || submitting.current) return;
    const request = { kind: 'reload' as const };
    submitting.current = request;
    setReloading(true);
    const result = await file.refetch();
    if (submitting.current !== request) return;
    const next = result.isSuccess ? documentFor(result.data, path) : null;
    if (!next || (dirty && next.problem)) {
      setIssue(`Could not reload the file. ${next?.problem ?? errorMessage(result.error)}`);
    } else {
      setBase(next);
      edit(next.text);
      // Clear the previous document's undo history only on deliberate reload.
      setGeneration((value) => value + 1);
      setIssue(null);
      setConflict(false);
    }
    submitting.current = null;
    setReloading(false);
    dismiss();
  }

  const fileName = path.split('/').pop() || path;
  const fullPath =
    path !== fileName ? (
      <p className="font-mono text-caption text-label-secondary wrap-anywhere">{path}</p>
    ) : null;
  const description = [
    'editor-save-hint',
    replacedOnStart && 'editor-overwrite',
    issue && 'editor-save-issue',
  ]
    .filter(Boolean)
    .join(' ');
  const readOnly = !!reason || reloading;
  const extensions = useMemo<Extension[]>(
    () => [
      ...languageFor(path),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        'aria-label': `Contents of ${path}`,
        'aria-describedby': description,
        'aria-readonly': String(readOnly),
        tabindex: '0',
      }),
    ],
    [path, description, readOnly],
  );
  const reloadPrompt = prompt === 'reload' && !blocked;
  const dialogOpen = !!prompt || blocked;
  useEffect(() => {
    if (busy && dialogOpen) keepEditing.current?.focus();
  }, [busy, dialogOpen]);
  const hint = write.isPending
    ? 'Saving…'
    : reloading
      ? 'Reloading…'
      : !base
        ? 'Reading file…'
        : (reason ??
          (oversized
            ? `This draft exceeds the ${formatBytes(maxBytes)} edit limit. Shorten it or upload a file instead.`
            : dirty
              ? replacedOnStart
                ? 'Unsaved changes.'
                : 'Unsaved changes. Most servers read configuration files on restart.'
              : conflict
                ? 'Reload from server to see the current file.'
                : replacedOnStart
                  ? 'Saved.'
                  : 'Saved. Changes usually take effect after a restart.'));

  return (
    <section
      aria-label={`Editing ${fileName}`}
      className={cn('flex min-h-0 min-w-0 flex-col gap-3', className)}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          if (!dialogOpen && !event.repeat) save();
        }
      }}
    >
      {replacedOnStart && base ? (
        <Alert variant="warning" role="note" className="wrap-anywhere px-[min(0.875rem,4vw)] py-2">
          <AlertDescription className="flex flex-row flex-wrap items-center gap-x-4 gap-y-1 text-subhead text-label">
            <span id="editor-overwrite">{replacementWarning}</span>
            {canEditSettings ? (
              <Link
                to={`/servers/${serverId}/settings`}
                className="inline-flex min-h-11 items-center font-medium underline underline-offset-4"
              >
                Open Settings
              </Link>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="font-sans text-title-3 font-semibold text-label wrap-anywhere">
            {fileName}
          </h3>
          {dirty ? (
            <span className="rounded-pill border border-pill-border bg-pill px-2 py-0.5 text-caption font-medium text-label">
              Unsaved
            </span>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {base && !reason ? (
            <span className="hidden items-center gap-1.5 text-caption text-label-secondary sm:flex">
              <Kbd>{isApplePlatform() ? '⌘' : 'Ctrl'}</Kbd>
              <Kbd>S</Kbd> to save
            </span>
          ) : null}
          {base ? (
            <Button
              aria-describedby={description}
              className={ACTION}
              disabled={!canSave}
              isLoading={write.isPending}
              onClick={() => save()}
            >
              <span className="flex items-center gap-2">
                <Save aria-hidden />
                Save
              </span>
            </Button>
          ) : null}
          <Button
            className={ACTION}
            disabled={busy}
            onClick={() => (dirty ? setPrompt('close') : onClose())}
            variant="outline"
          >
            <Close aria-hidden />
            Close
          </Button>
        </div>
      </div>
      {fullPath && path.length > 80 ? (
        <details>
          <summary className="min-h-11 cursor-pointer py-3 text-subhead font-medium text-label underline underline-offset-4">
            Full path
          </summary>
          {fullPath}
        </details>
      ) : (
        fullPath
      )}
      {file.isError && !base ? (
        <ErrorState
          error={file.error}
          onRetry={() => void file.refetch()}
          title="Couldn’t open that file"
          variant="inline"
        />
      ) : (
        <>
          <p
            className="text-subhead text-label-secondary wrap-anywhere"
            id="editor-save-hint"
            role="status"
          >
            {hint}
          </p>
          {issue ? (
            <Alert id="editor-save-issue" variant="warning" role="alert" className="wrap-anywhere">
              <AlertTitle className="font-sans">{issue}</AlertTitle>
              <AlertDescription>
                {conflict && dirty
                  ? 'Your draft is still here. Copy it before reloading the server file.'
                  : dirty
                    ? 'Your draft is still here.'
                    : 'Try reloading the server file.'}
              </AlertDescription>
            </Alert>
          ) : null}
          {base ? (
            <div className="overflow-hidden rounded-md border border-separator-strong dark:[&_.cm-gutters]:text-label-secondary!">
              <CodeMirror
                key={generation}
                editable={!readOnly}
                onCreateEditor={(view) => {
                  editor.current = view;
                }}
                extensions={extensions}
                height="clamp(16rem,44vh,36rem)"
                onChange={edit}
                readOnly={readOnly}
                theme={resolved === 'dark' ? oneDark : 'light'}
                value={draft}
              />
            </div>
          ) : (
            <Skeleton className="h-[clamp(16rem,44vh,36rem)] rounded-md" />
          )}
          {base ? (
            <div className="flex flex-wrap gap-2">
              <Button
                className={ACTION}
                variant="outline"
                disabled={write.isPending}
                onClick={() => {
                  if (reloading) return dismiss();
                  if (dirty) setPrompt('reload');
                  else void reload();
                }}
              >
                {reloading ? 'Cancel reload' : 'Reload from server'}
              </Button>
              {dirty ? (
                <Button
                  className={ACTION}
                  variant="ghost"
                  onClick={async () => {
                    const copied = await copyToClipboard(encoded);
                    toast.create({
                      title: copied
                        ? 'Draft copied'
                        : 'Could not copy the draft. Select and copy the text instead.',
                      type: copied ? 'success' : 'error',
                    });
                  }}
                >
                  Copy draft
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      <AlertDialog
        open={dialogOpen}
        initialFocusEl={() => keepEditing.current}
        finalFocusEl={() => (write.isPending ? (editor.current?.contentDOM ?? null) : null)}
        onOpenChange={({ open }) => {
          if (!open) dismiss();
        }}
      >
        <AlertDialogContent size="sm" className="[--space:min(1.5rem,5vw)]">
          <AlertDialogBody
            className="flex flex-col gap-1 text-subhead text-label-secondary wrap-anywhere"
            tabIndex={0}
            aria-label="Unsaved changes"
            role="region"
          >
            <AlertDialogTitle className="font-sans text-title-3 font-semibold text-label">
              {write.isPending
                ? 'Saving file…'
                : reloading
                  ? 'Reloading file…'
                  : reloadPrompt
                    ? 'Reload from server?'
                    : replacedOnStart && canSave
                      ? 'Save edits?'
                      : `Leave ${fileName} without saving?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {write.isPending
                ? 'Wait for the save to finish or keep editing. The save will continue.'
                : reloading
                  ? 'Choose Keep editing to cancel the reload and keep your draft.'
                  : reloadPrompt
                    ? 'Reloading replaces your unsaved changes with the current server file.'
                    : replacedOnStart && canSave
                      ? `${replacementWarning} Discarding loses your draft.`
                      : 'Leaving discards your unsaved changes.'}
            </AlertDialogDescription>
          </AlertDialogBody>
          <AlertDialogFooter className="py-2 [&>button]:px-2">
            <AlertDialogCancel ref={keepEditing} className={ACTION}>
              Keep editing
            </AlertDialogCancel>
            {!reloadPrompt && canSave ? (
              <Button className={ACTION} onClick={() => save(true)} variant="outline">
                Save and leave
              </Button>
            ) : null}
            {!busy ? (
              <AlertDialogAction
                className={ACTION}
                onClick={() => (reloadPrompt ? void reload() : leave())}
                variant="destructive"
              >
                {reloadPrompt ? 'Discard and reload' : 'Discard changes'}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
