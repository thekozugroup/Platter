import { IncomingMessage } from 'node:http';
import { addAbortSignal } from 'node:stream';
import type Docker from 'dockerode';

// docker-modem normally buffers both JSON and error bodies before handing
// them to us. Stream every HTTP status instead, then check it ourselves.
const statuses: Record<number, boolean> = {};
for (let code = 100; code <= 999; code++) statuses[code] = true;

export class InspectionTooLarge extends Error {}

export function sampleDocker(
  docker: Docker,
  id: string,
  mode: 'boot',
  signal?: AbortSignal,
): Promise<Pick<Docker.ContainerInspectInfo, 'Id' | 'State'>>;
export function sampleDocker(
  docker: Docker,
  id: string,
  mode: 'single' | 'full',
  signal?: AbortSignal,
): Promise<Docker.ContainerStats>;
export async function sampleDocker(
  docker: Docker,
  id: string,
  mode: 'boot' | 'single' | 'full',
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const boot = mode === 'boot';
  const limit = boot ? 64 * 1024 : 256 * 1024;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    docker.modem.dial(
      {
        path: '/containers/' + encodeURIComponent(id) + (boot ? '/json?' : '/stats?'),
        method: 'GET',
        isStream: true,
        abortSignal: signal,
        options: boot ? {} : { stream: false, ...(mode === 'single' && { 'one-shot': true }) },
        statusCodes: statuses,
      },
      (error, stream) => {
        if (error) reject(error);
        else if (stream instanceof IncomingMessage) resolve(stream);
        else reject(new Error('Invalid Docker response stream.'));
      },
    );
  });
  try {
    signal?.throwIfAborted();
    if (response.statusCode !== 200) {
      throw Object.assign(new Error('Docker rejected the measurement.'), {
        statusCode: response.statusCode,
      });
    }
    if (signal) addAbortSignal(signal, response);
    function oversized(): never {
      if (boot) throw new InspectionTooLarge('Container inspection too large for fast sampling.');
      throw new Error('Docker statistics exceed the response limit.');
    }
    const length = Number(response.headers['content-length'] ?? limit);
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) oversized();
    const bytes = Buffer.alloc(length);
    let used = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      if (chunk.length > bytes.length - used) oversized();
      used += chunk.copy(bytes, used);
    }
    signal?.throwIfAborted();
    // A parse error can quote raw Docker configuration. Keep it private.
    try {
      return JSON.parse(bytes.toString('utf8', 0, used)) as unknown;
    } catch {
      throw new Error('Invalid Docker measurement.');
    }
  } finally {
    response.destroy();
  }
}
