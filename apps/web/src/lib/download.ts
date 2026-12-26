import { api } from './api-client.js';

interface Grant {
  id: string;
  token: string;
}
type Status = { state: 'pending' | 'failed' } | { state: 'accepted'; sizeBytes: number };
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

/** Wait only for handoff. The browser owns disk writes, progress and cancellation. */
export async function startDownload(
  path: string,
  body: { path: string } | Record<string, never>,
): Promise<void> {
  // A second navigation would cancel the previous one while headers are pending.
  if (starting) throw new Error('Wait for the previous download to start.');
  starting = true;
  const controller = new AbortController();
  const signal = controller.signal;
  const timer = setTimeout(() => controller.abort(), 35_000);
  const stop = api.onTokenChange((token) => {
    if (!token) controller.abort();
  });
  try {
    const grant = await api.post<Grant>(path, body, { signal });
    if (signal.aborted || !api.accessToken) throw new Error('Sign in to start a download.');
    submit(grant);
    for (let wait = 200; !signal.aborted; wait = Math.min(wait * 2, 2500)) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (signal.aborted) break;
      const status = await api
        .post<Status>('/downloads/status', { id: grant.id }, { signal })
        .catch(() => null);
      if (!status) break;
      if (status.state === 'accepted') return;
      if (status.state === 'failed')
        throw new Error('The download could not start. Check access and refresh the list.');
    }
    throw new Error(
      'Could not confirm the download started. Check your browser downloads before retrying.',
    );
  } finally {
    stop();
    clearTimeout(timer);
    starting = false;
  }
}
