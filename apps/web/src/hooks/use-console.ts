import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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

interface BufferState {
  lines: LogLine[];
  /** Count arrivals separately from retained lines, including those evicted before a flush. */
  received: number;
}

function emptyBuffer(): BufferState {
  return { lines: [], received: 0 };
}

function lineKey(line: LogLine): string {
  return `${line.timestamp}\u0000${line.stream}\u0000${line.content}`;
}

/** Match each old occurrence at most once. The same hub can prove a line is new by sequence. */
function append(
  previous: BufferState,
  pending: BufferState,
  backlog?: readonly LogLine[],
  knownSequence?: number,
): BufferState {
  const merged = previous.lines.concat(pending.lines);
  let received = previous.received + pending.received;
  if (backlog?.length) {
    const counts = new Map<string, number>();
    for (const line of merged) {
      const key = lineKey(line);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const line of backlog) {
      const key = lineKey(line);
      const seen = counts.get(key) ?? 0;
      if (seen && (knownSequence === undefined || line.seq <= knownSequence)) {
        counts.set(key, seen - 1);
      } else {
        merged.push(line);
        received++;
      }
    }
    merged.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  }
  return {
    lines: merged.length > LINE_BUFFER_CAP ? merged.slice(-LINE_BUFFER_CAP) : merged,
    received,
  };
}

export interface UseConsoleResult extends BufferState {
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

export function useConsole(serverId: string, enabled = true, readStats = true): UseConsoleResult {
  const queryClient = useQueryClient();
  const [historyGap, setHistoryGap] = useState(false);
  const [buffer, setBuffer] = useState(emptyBuffer);
  const [connectionState, setConnectionState] = useState<ConnectionState>('closed');
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null);
  const [lastExitCode, setLastExitCode] = useState<number | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [stats, setStats] = useState<ServerStats | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const pendingRef = useRef(emptyBuffer());
  const latest = useRef<number | undefined>(undefined);
  const clearedThrough = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const socketRef = useRef<ConsoleSocket | null>(null);

  // Losing server.view does not revoke console.read or the command channel.
  // Drop the exact live cache entry, never an explicit Monitoring snapshot.
  const canReadStats = useRef(readStats);
  const expiry = useRef<number | undefined>(undefined);
  const forgetStats = useCallback(() => {
    window.clearTimeout(expiry.current);
    setStats(null);
    queryClient.removeQueries({ queryKey: queryKeys.servers.stats(serverId), exact: true });
  }, [queryClient, serverId]);

  useLayoutEffect(() => {
    canReadStats.current = readStats;
    if (!readStats) forgetStats();
  }, [readStats, forgetStats]);

  // Stable for the component's lifetime: recreating the throttle on every render would
  // reset its window and defeat the batching.
  const flush = useMemo(
    () =>
      throttle(() => {
        if (!mountedRef.current || !pendingRef.current.received) return;
        const pending = pendingRef.current;
        pendingRef.current = emptyBuffer();
        setBuffer((previous) => append(previous, pending));
      }, FLUSH_INTERVAL_MS),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    pendingRef.current = emptyBuffer();
    setBuffer(emptyBuffer());
    latest.current = undefined;
    clearedThrough.current = undefined;
    let streamId: string | undefined;
    let statusSeen: ServerStatus | undefined;
    setHistoryGap(false);
    setServerStatus(null);
    setLastExitCode(null);
    setStats(null);
    setNotice(null);
    setCanWrite(false);

    if (!enabled) {
      setConnectionState('closed');
      return;
    }

    const socket = new ConsoleSocket(serverId, {
      onLog: (line) => {
        if (latest.current !== undefined && line.seq !== latest.current + 1) {
          setHistoryGap(true);
          if (line.seq <= latest.current) clearedThrough.current = undefined;
        }
        latest.current = line.seq;
        // Background tabs can suspend the flush timer. Trim in chunks so a
        // burst cannot accumulate indefinitely or copy the buffer per line.
        const pending = pendingRef.current;
        if (pending.lines.length >= LINE_BUFFER_CAP * 2) {
          pending.lines = pending.lines.slice(-LINE_BUFFER_CAP);
        }
        pending.lines.push(line);
        pending.received++;
        if (pending.received === LINE_BUFFER_CAP + 1) setHistoryGap(true);
        flush();
      },
      onBacklog: (backlog, nextStreamId) => {
        if (!mountedRef.current) return;
        // A new hub can renumber hydrated history, even to an apparently contiguous
        // sequence. Older servers omit the ID, so also check both ends of the replay.
        const first = backlog[0]?.seq;
        const last = backlog.at(-1)?.seq;
        const previous = latest.current;
        const rewind = previous !== undefined && (last === undefined || last < previous);
        // A delayed, shorter snapshot from this exact hub cannot reset the cursor.
        if (streamId && streamId === nextStreamId && rewind) return;
        const reset = streamId !== nextStreamId || rewind;
        if (previous !== undefined && (reset || (first !== undefined && first > previous + 1))) {
          setHistoryGap(true);
        }
        // Clear also covers queued output. A replay from the same stream must
        // leave that output hidden, but a new stream can reuse its numbers.
        if (reset) clearedThrough.current = undefined;
        const cutoff = clearedThrough.current;
        const replay = cutoff === undefined ? backlog : backlog.filter((line) => line.seq > cutoff);
        const knownSequence = streamId && !reset ? previous : undefined;
        streamId = nextStreamId;
        latest.current = last;
        const pending = pendingRef.current;
        pendingRef.current = emptyBuffer();
        setBuffer((buffer) => append(buffer, pending, replay, knownSequence));
      },
      onStatus: (status, exitCode) => {
        setServerStatus(status);
        if (statusSeen !== status) forgetStats();
        statusSeen = status;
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
        if (
          !canReadStats.current ||
          nextStats.serverId !== serverId ||
          nextStats.status !== statusSeen
        )
          return;
        // Even a healthy console can stop receiving readings. Bound their lifetime
        // from receipt without assuming the browser and server clocks are aligned.
        window.clearTimeout(expiry.current);
        expiry.current = window.setTimeout(forgetStats, 20_000);
        setStats(nextStats);
        queryClient.setQueryData(queryKeys.servers.stats(serverId), nextStats);
      },
      onStateChange: (state, detail) => {
        setConnectionState(state);
        if (state !== 'open') {
          statusSeen = undefined;
          forgetStats();
          setServerStatus(null);
        }
        setCanWrite(state === 'open' ? (detail?.canWrite ?? false) : false);
      },
      onAccessChange: () => {
        flush.cancel();
        pendingRef.current = emptyBuffer();
        latest.current = undefined;
        clearedThrough.current = undefined;
        streamId = undefined;
        setHistoryGap(false);
        setBuffer(emptyBuffer());
        setLastExitCode(null);
        setCanWrite(false);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.servers.detail(serverId),
          exact: true,
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.servers.lists });
      },
      onError: (message) => setNotice(message),
    });

    socketRef.current = socket;
    socket.connect();

    return () => {
      mountedRef.current = false;
      flush.cancel();
      socket.close();
      socketRef.current = null;
    };
  }, [serverId, queryClient, flush, enabled, forgetStats]);

  const sendCommand = useCallback(
    (command: string) => socketRef.current?.sendCommand(command) ?? false,
    [],
  );
  const requestBacklog = useCallback(
    (count?: number) => socketRef.current?.requestBacklog(count),
    [],
  );
  const clear = useCallback(() => {
    clearedThrough.current = latest.current;
    pendingRef.current = emptyBuffer();
    setHistoryGap(false);
    setBuffer(emptyBuffer());
  }, []);
  const dismissNotice = useCallback(() => setNotice(null), []);

  return {
    ...(enabled ? buffer : emptyBuffer()),
    historyGap: enabled && historyGap,
    connectionState: enabled ? connectionState : 'closed',
    serverStatus: enabled ? serverStatus : null,
    lastExitCode: enabled ? lastExitCode : null,
    canWrite: enabled && canWrite,
    stats: enabled && readStats && stats?.serverId === serverId ? stats : null,
    notice: enabled ? notice : null,
    dismissNotice,
    sendCommand,
    requestBacklog,
    clear,
  };
}
