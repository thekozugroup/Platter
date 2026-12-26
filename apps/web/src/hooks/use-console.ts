import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { LogLine, Server, ServerStats, ServerStatus } from '@platter/shared';
import { ConsoleSocket, type ConnectionState } from '@/lib/console-socket.js';
import { queryKeys } from '@/lib/query.js';
import { throttle } from '@/lib/utils.js';

/**
 * The console screen's one hook. One `ConsoleSocket` per `serverId`, created in a ref so a
 * re-render never tears it down, torn down for real only on unmount or when `serverId`
 * changes. A server logging thousands of lines a minute must produce one batched render
 * every `FLUSH_INTERVAL_MS`, not one render per line — that is what `throttle` buys here.
 */

/** Kept above the API's own scrollback (`LIMITS.consoleScrollback`, 500) so a full backlog
 *  fetch plus a burst of live lines does not immediately evict the backlog that just arrived. */
const LINE_BUFFER_CAP = 2000;
const FLUSH_INTERVAL_MS = 150;

/** What makes two log lines the same line. See `onBacklog`. */
function lineKey(line: LogLine): string {
  return `${line.timestamp}\u0000${line.stream}\u0000${line.content}`;
}

/**
 * Keep repeated messages even when the server emitted them in the same millisecond.
 * Match each previous occurrence against at most one occurrence in the replay.
 */
function mergeLines(
  previous: readonly LogLine[],
  pending: readonly LogLine[],
  backlog: readonly LogLine[],
): LogLine[] {
  const merged = previous.concat(pending);
  const counts = new Map<string, number>();
  for (const line of merged) {
    const key = lineKey(line);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const line of backlog) {
    const key = lineKey(line);
    const seen = counts.get(key) ?? 0;
    if (seen) counts.set(key, seen - 1);
    else merged.push(line);
  }
  merged.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return merged.length > LINE_BUFFER_CAP ? merged.slice(merged.length - LINE_BUFFER_CAP) : merged;
}

export interface UseConsoleResult {
  lines: LogLine[];
  historyGap: boolean;
  connectionState: ConnectionState;
  serverStatus: ServerStatus | null;
  lastExitCode: number | null;
  /** Whether this socket is currently allowed to send commands (permission, not connection). */
  canWrite: boolean;
  stats: ServerStats | null;
  /** A non-fatal problem reported by the socket (e.g. "too many open consoles"). */
  notice: string | null;
  dismissNotice: () => void;
  /** False when the socket cannot accept input right now (disconnected or read-only). */
  sendCommand: (command: string) => boolean;
  /** Merge a fresh read of the API scrollback into the on-screen buffer. */
  requestBacklog: (lines?: number) => void;
  /** Clears the on-screen buffer without touching the connection. */
  clear: () => void;
}

export function useConsole(serverId: string): UseConsoleResult {
  const queryClient = useQueryClient();
  const [historyGap, setHistoryGap] = useState(false);
  const [lines, setLines] = useState<LogLine[]>([]);
  const [connectionState, setConnectionState] = useState<ConnectionState>('closed');
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null);
  const [lastExitCode, setLastExitCode] = useState<number | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [stats, setStats] = useState<ServerStats | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const pendingRef = useRef<LogLine[]>([]);
  const mountedRef = useRef(true);
  const socketRef = useRef<ConsoleSocket | null>(null);

  // Stable for the component's lifetime: recreating the throttle on every render would
  // reset its window and defeat the batching.
  const flush = useMemo(
    () =>
      throttle(() => {
        if (!mountedRef.current || pendingRef.current.length === 0) return;
        const incoming = pendingRef.current;
        pendingRef.current = [];
        setLines((previous) => {
          const merged = previous.length === 0 ? incoming : previous.concat(incoming);
          return merged.length > LINE_BUFFER_CAP
            ? merged.slice(merged.length - LINE_BUFFER_CAP)
            : merged;
        });
      }, FLUSH_INTERVAL_MS),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    pendingRef.current = [];
    setLines([]);
    let lastSequence: number | undefined;
    const track = (first: LogLine, last: LogLine) => {
      // Sequence numbers can restart. A forward jump signals a possible gap,
      // not an exact count of missed lines.
      if (lastSequence !== undefined && first.seq > lastSequence + 1) setHistoryGap(true);
      lastSequence = last.seq;
    };
    setHistoryGap(false);
    setServerStatus(null);
    setLastExitCode(null);
    setStats(null);
    setNotice(null);
    setCanWrite(false);

    const socket = new ConsoleSocket(serverId, {
      onLog: (line) => {
        track(line, line);
        // Background tabs can suspend the flush timer. Trim in chunks so a
        // burst cannot accumulate indefinitely or copy the buffer per line.
        if (pendingRef.current.length >= LINE_BUFFER_CAP * 2) {
          pendingRef.current = pendingRef.current.slice(-LINE_BUFFER_CAP);
        }
        pendingRef.current.push(line);
        flush();
      },
      onBacklog: (backlog) => {
        /*
         * Merged, not replaced.
         *
         * The API answers with its whole scrollback rather than the part we are missing, so
         * this used to overwrite the buffer — which on a reconnect threw away everything
         * past the server's ring. An operator reading a stack trace had it vanish because
         * the wifi blinked. It also dropped whatever was sitting in the throttle window,
         * which is how lines that arrived in the last 150ms went missing entirely.
         *
         * Identity is the line's own content and time, not its sequence number: `seq` is
         * assigned by the hub and restarts at one when Platter does, so two different lines
         * can share it across a reconnect. Sorting is stable, so lines written within the
         * same second keep the order they arrived in.
         */
        if (!mountedRef.current) return;
        const last = backlog.at(-1);
        if (backlog[0] && last) track(backlog[0], last);
        const pending = pendingRef.current;
        pendingRef.current = [];
        setLines((previous) => mergeLines(previous, pending, backlog));
      },
      onStatus: (status, exitCode) => {
        setServerStatus(status);
        setLastExitCode(exitCode);
        // Keeps every other screen reading this server's status (the header pill, the
        // dashboard grid) in sync without waiting for their own next poll.
        queryClient.setQueryData<Server>(queryKeys.servers.detail(serverId), (previous) =>
          previous ? { ...previous, status } : previous,
        );
        // Only the list views. `servers.all` is also a prefix of this server's files,
        // backups, schedules and metric caches, and one boot emits four status changes —
        // enough to refetch an open Files tab and every chart four times over.
        void queryClient.invalidateQueries({ queryKey: queryKeys.servers.lists });
      },
      onStats: (nextStats) => {
        setStats(nextStats);
        queryClient.setQueryData(queryKeys.servers.stats(serverId), nextStats);
      },
      onStateChange: (state, detail) => {
        setConnectionState(state);
        setCanWrite(state === 'open' ? (detail?.canWrite ?? false) : false);
      },
      onError: (message) => setNotice(message),
    });

    socketRef.current = socket;
    socket.connect();

    return () => {
      mountedRef.current = false;
      socket.close();
      socketRef.current = null;
    };
  }, [serverId, queryClient, flush]);

  const sendCommand = useCallback(
    (command: string) => socketRef.current?.sendCommand(command) ?? false,
    [],
  );
  const requestBacklog = useCallback(
    (count?: number) => socketRef.current?.requestBacklog(count),
    [],
  );
  const clear = useCallback(() => {
    pendingRef.current = [];
    setHistoryGap(false);
    setLines([]);
  }, []);
  const dismissNotice = useCallback(() => setNotice(null), []);

  return {
    lines,
    historyGap,
    connectionState,
    serverStatus,
    lastExitCode,
    canWrite,
    stats,
    notice,
    dismissNotice,
    sendCommand,
    requestBacklog,
    clear,
  };
}
