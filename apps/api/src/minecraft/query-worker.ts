import { spawn } from 'node:child_process';
import { Socket } from 'node:net';
import type { z } from 'zod';
import { Deferred } from '../lib/async.js';
import { nativeExecutable, nativeResult, nativeUnavailable } from '../lib/native.js';

// The admission slot is held by query.ts from before DNS until the reply or
// process exit. Never multiplex requests on a pipe. Reuse only a healthy,
// fully idle process; the Rust side opens a different socket for every job.
const IDLE_MS = 30_000;
const MAX_REPLY = 1024 * 1024;
const MAX_JOBS = 256;
const processes = new Set<QueryProcess>();
const idle = new Set<QueryProcess>();

class QueryProcess {
  private readonly child = spawn(nativeExecutable('platter-query'), ['--stream'], {
    env: {},
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  readonly closed = new Deferred<void>();
  private retirement?: NodeJS.Timeout;
  private reply?: Deferred<string>;
  private number = 0;
  private stopping = false;
  private chunks: Buffer[] = [];
  private length = 0;

  constructor() {
    processes.add(this);
    const child = this.child;
    child.on('error', this.stop);
    child.stdin.on('error', this.stop);
    child.stdout.on('error', this.stop);
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
    child.once('close', () => {
      clearTimeout(this.retirement);
      idle.delete(this);
      processes.delete(this);
      this.reply?.reject(nativeUnavailable());
      this.closed.resolve();
    });
  }

  readonly stop = () => {
    if (this.stopping || this.closed.settled) return;
    this.stopping = true;
    idle.delete(this);
    clearTimeout(this.retirement);
    this.child.kill('SIGKILL');
  };

  private receive(chunk: Buffer) {
    if (this.stopping) return;
    this.length += chunk.length;
    if (!this.reply || this.reply.settled || this.length > MAX_REPLY) return this.stop();
    this.chunks.push(chunk);
    const end = chunk.indexOf(10);
    if (end === -1) return;
    if (end !== chunk.length - 1) return this.stop();
    const line = Buffer.concat(this.chunks, this.length).toString('utf8');
    const prefix = `${this.number} `;
    if (!line.startsWith(prefix)) return this.stop();
    this.reply.resolve(line.slice(prefix.length, -1));
  }

  private keepAlive(active: boolean) {
    // A short-lived CLI or test process can exit with idle helpers. EOF on
    // the inherited pipe then stops the reader without a separate daemon.
    if (active) this.child.ref();
    else this.child.unref();
    for (const stream of [this.child.stdin, this.child.stdout]) {
      if (stream instanceof Socket) {
        if (active) stream.ref();
        else stream.unref();
      }
    }
  }

  async run<T>(input: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    idle.delete(this);
    clearTimeout(this.retirement);
    this.keepAlive(true);
    this.number++;
    const reply = new Deferred<string>();
    this.reply = reply;
    signal.addEventListener('abort', this.stop, { once: true });
    try {
      signal.throwIfAborted();
      this.child.stdin.write(input + '\n');
      const result = nativeResult(await reply.promise, schema);
      signal.throwIfAborted();
      return result;
    } catch (cause) {
      this.stop();
      throw cause;
    } finally {
      signal.removeEventListener('abort', this.stop);
      delete this.reply;
      this.chunks = [];
      this.length = 0;
      if (this.number === MAX_JOBS) this.stop();
      if (this.stopping || this.closed.settled) {
        await this.closed.promise;
      } else {
        idle.add(this);
        this.retirement = setTimeout(this.stop, IDLE_MS).unref();
        this.keepAlive(false);
      }
    }
  }
}

export function runQuery<T>(request: object, schema: z.ZodType<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > 1024) throw nativeUnavailable();
  const worker = idle.values().next().value ?? new QueryProcess();
  return worker.run(input, schema, signal);
}

export async function closeQueryWorkers() {
  const active = [...processes];
  for (const worker of active) worker.stop();
  await Promise.all(active.map((worker) => worker.closed.promise));
}
