import { PlatterError } from '@platter/shared';
import type Docker from 'dockerode';
import type { PullProgress } from './driver.js';

const MAX_EVENT_BYTES = 64 * 1024;
const MAX_LAYERS = 1024;
const IDLE_MS = 5 * 60 * 1000;

type Watcher = (progress: PullProgress) => void;
interface Pull {
  listeners: Set<Watcher>;
  result: Promise<void>;
}

function failure(message: string): PlatterError {
  return new PlatterError('driver_error', message, { retryable: true });
}

/** Share active downloads on this daemon. A later explicit pull still checks the registry. */
export class ImagePulls {
  private readonly active = new Map<string, Pull>();

  pull(docker: Docker, image: string, listener?: Watcher): Promise<void> {
    let job = this.active.get(image);
    if (!job) {
      const listeners = new Set<Watcher>();
      const result = download(docker, image, listeners).finally(() => this.active.delete(image));
      job = { listeners, result };
      this.active.set(image, job);
    }
    if (listener) job.listeners.add(listener);
    return job.result;
  }
}

async function download(docker: Docker, image: string, listeners: Set<Watcher>): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IDLE_MS);
  timer.unref();
  try {
    const stream = await docker.pull(image, { abortSignal: controller.signal });
    const progress = new Progress();
    // Buffer exactly one bounded NDJSON record. A UTF-8 codepoint can cross chunks.
    const pending = Buffer.alloc(MAX_EVENT_BYTES);
    let used = 0;
    for await (const data of stream as AsyncIterable<Buffer>) {
      timer.refresh();
      let offset = 0;
      while (offset < data.length) {
        const newline = data.indexOf(10, offset);
        const end = newline === -1 ? data.length : newline;
        if (used + end - offset > MAX_EVENT_BYTES)
          throw failure('Docker returned an oversized image progress message.');
        used += data.copy(pending, used, offset, end);
        if (newline === -1) break;
        progress.handle(pending.toString('utf8', 0, used), listeners);
        used = 0;
        offset = end + 1;
      }
    }
    if (used) progress.handle(pending.toString('utf8', 0, used), listeners);
    if (controller.signal.aborted) throw failure('The image download stopped responding.');
  } catch (error) {
    if (controller.signal.aborted) throw failure('The image download stopped responding.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

class Progress {
  private readonly layers = new Map<string, { current: number; total: number }>();
  private done = 0;
  private size = 0;

  handle(raw: string, listeners: Set<Watcher>): void {
    if (!raw.trim()) return;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      throw failure('Docker returned an unreadable image progress message.');
    }
    if (!event || typeof event !== 'object' || Array.isArray(event))
      throw failure('Docker returned an invalid image progress message.');
    const { error, errorDetail, status, id, progressDetail } = event as Record<string, unknown>;
    if (typeof error === 'string' || errorDetail)
      throw failure(
        typeof error === 'string' && error
          ? 'The image could not be pulled: ' + error.slice(0, 512)
          : 'The image could not be pulled.',
      );
    if (!listeners.size) return;

    if (
      typeof id === 'string' &&
      id.length <= 128 &&
      progressDetail &&
      typeof progressDetail === 'object'
    ) {
      const { current, total } = progressDetail as Record<string, unknown>;
      if (
        typeof current === 'number' &&
        Number.isSafeInteger(current) &&
        current >= 0 &&
        typeof total === 'number' &&
        Number.isSafeInteger(total) &&
        total > 0
      ) {
        const prior = this.layers.get(id);
        if (prior || this.layers.size < MAX_LAYERS) {
          this.done += current - (prior?.current ?? 0);
          this.size += total - (prior?.total ?? 0);
          this.layers.set(id, { current, total });
        }
      }
    }

    const update = {
      status: typeof status === 'string' ? status : 'Pulling',
      progress: this.size > 0 ? Math.min(1, this.done / this.size) : null,
    };
    for (const observe of listeners) {
      try {
        observe(update);
      } catch {
        // A closed console must not interrupt installs for other servers.
        listeners.delete(observe);
      }
    }
  }
}
