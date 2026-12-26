import { api, ApiError, NetworkError } from './api-client.js';

interface Grant {
  id: string;
  token: string;
}
type Status =
  | { state: 'pending' | 'failed' }
  | { state: 'checking'; checkedBytes: number; sizeBytes: number | null }
  | { state: 'accepted'; sizeBytes: number };

interface DownloadOptions {
  signal?: AbortSignal;
  onCheck?: (bytes: number, total: number | null) => void;
}

let starting = false;

/** Attachments are native navigations. The tiny form carries a one-use proof,
 * never the Bearer token, and no credential appears in history or the URL. */
function submit({ id, token }: Grant) {
  const url = new URL(api.url('/downloads/consume'), window.location.origin);
  if (
    url.origin !== window.location.origin ||
    !/^[a-f0-9]{32}$/.test(id) ||
    !/^[a-f0-9]{64}$/.test(token)
  )
    throw new Error('The download could not be prepared. Try again.');
  const form = document.createElement('form');
  form.hidden = true;
  form.method = 'post';
  form.target = '_self';
  form.action = url.href;
  form.autocomplete = 'off';
  for (const [name, value] of Object.entries({ id, token })) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  try {
    form.submit();
  } finally {
    form.remove();
  }
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/** Wait only for handoff. The browser owns disk writes, progress and cancellation. */
export async function startDownload(
  path: string,
  body: { path: string } | Record<string, never>,
  options: DownloadOptions = {},
): Promise<void> {
  // A second navigation would cancel the previous one while headers are pending.
  if (starting) throw new Error('Wait for the previous download to start.');
  starting = true;
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort();
  let timer = setTimeout(cancel, 35_000);
  let checking = false;
  let submitted: string | undefined;
  options.signal?.addEventListener('abort', cancel, { once: true });
  const stop = api.onTokenChange((token) => {
    if (!token) controller.abort();
  });
  try {
    options.signal?.throwIfAborted();
    const grant = await api.post<Grant>(path, body, { signal });
    options.signal?.throwIfAborted();
    if (signal.aborted || !api.accessToken) throw new Error('Sign in to start a download.');
    submit(grant);
    submitted = grant.id;
    let interrupted = false;
    for (let wait = 200; !signal.aborted; wait = Math.min(wait * 2, checking ? 5000 : 2500)) {
      await pause(wait, signal);
      if (signal.aborted) break;
      let status: Status;
      try {
        status = await api.post<Status>(
          '/downloads/status',
          { id: grant.id },
          {
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          },
        );
      } catch (error) {
        // A dropped poll need not end a long check. Only repeat the
        // receipt lookup. Never submit a second form or mint a new grant.
        if (
          !signal.aborted &&
          !interrupted &&
          (error instanceof NetworkError || (error instanceof ApiError && error.retryable))
        ) {
          interrupted = true;
          continue;
        }
        cancel();
        break;
      }
      if (signal.aborted) break;
      interrupted = false;
      if (status.state === 'checking') {
        // The proof has already been consumed. Reading an entire large
        // backup can outlast its original 30-second admission window.
        if (!checking) {
          checking = true;
          clearTimeout(timer);
          timer = setTimeout(cancel, 60 * 60_000 + 35_000);
        }
        options.onCheck?.(status.checkedBytes, status.sizeBytes);
      }
      if (status.state === 'accepted') return;
      if (status.state === 'failed')
        throw new Error('The download could not start. Check access and refresh the list.');
    }
    throw new Error(
      'Could not confirm the download started. Check your browser downloads before retrying.',
    );
  } catch (error) {
    if (options.signal?.aborted) throw new DOMException('Download cancelled', 'AbortError');
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    if (signal.aborted && submitted && api.accessToken) {
      // Only the issuing sign-in can cancel a pending check. Once a
      // transfer starts the browser owns it, including cancellation.
      void api
        .post(
          '/downloads/status',
          { id: submitted, cancel: true },
          { signal: AbortSignal.timeout(5000) },
        )
        .catch(() => {});
    }
    stop();
    clearTimeout(timer);
    starting = false;
  }
}
