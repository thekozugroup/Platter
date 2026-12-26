import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { recoverOwner, RecoveryError } from './owner-recovery.js';

async function main() {
  const { stdin, stdout, stderr, argv } = process;
  const mode = argv[2];
  if (
    argv.length !== 3 ||
    (mode !== 'password' && mode !== 'authenticator') ||
    !stdin.isTTY ||
    !stdout.isTTY ||
    !stderr.isTTY
  )
    throw new RecoveryError(
      'Use a private interactive terminal and select password or authenticator.',
    );
  // Keep editing and backspace, but suppress echo and history for every prompt.
  const sink = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const terminal = createInterface({ input: stdin, output: sink, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  terminal.on('SIGINT', () => terminal.close());
  terminal.on('close', () => cancel.abort());
  try {
    stdout.write('Offline owner recovery. Input is hidden. Press Ctrl+C to cancel.\n');
    await recoverOwner(
      mode,
      {
        signal: cancel.signal,
        async ask(prompt) {
          if (cancel.signal.aborted) throw new RecoveryError('Cancelled.');
          stdout.write(prompt + ': ');
          try {
            return await terminal.question('', { signal: cancel.signal });
          } catch (error) {
            if (cancel.signal.aborted) throw new RecoveryError('Cancelled.');
            throw error;
          } finally {
            stdout.write('\n');
          }
        },
        display(text) {
          stdout.write(text + '\n');
        },
      },
      process.env,
    );
  } finally {
    terminal.close();
  }
}

main().catch((error: unknown) => {
  // Never dump SQLite errors, paths, supplied input or account records.
  console.error(
    error instanceof RecoveryError
      ? error.message
      : 'Could not confirm recovery. Check the stopped installation and its audit log before retrying.',
  );
  process.exitCode = 1;
});
