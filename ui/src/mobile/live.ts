import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../lib/api";
import { webGetJson } from "../lib/bridge";
import { planLiveSync } from "../lib/mobile-live";
import {
  hiddenKey,
  isSyncDoc,
  loadHidden,
  loadMemory,
  mergeSync,
  saveMemory,
  type SyncMemory,
} from "../lib/mobile-sync";
import { useWorkspace } from "../lib/workspace";
import { reattachName, type Project, type Server, type SessionV3 } from "../lib/workspace-model";

/** How often the list is re-read while the page is visible. */
const POLL_MS = 10_000;
/** The longest the first read holds the list back. */
const FIRST_READ_HOLD_MS = 2000;
/** An unreachable server is retried after this, doubling up to the ceiling. */
const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** Whether the web host can reach a server, from the last attempt. */
export type Reach = {
  ok: boolean;
  /** Why the last attempt failed. */
  error?: string;
  /** When the next attempt is due (ms since epoch) — set only while failing. */
  retryAt?: number;
  backoff?: number;
};

export type SyncStatus = {
  /** What the last document said (`rmux.mobile.sync`). */
  memory: SyncMemory;
  /** `none` until a desktop has pushed one (the server answered 404). */
  state: "unknown" | "none" | "ok" | "error";
  error?: string;
  checkedAt?: number;
};

export type LiveState = {
  /** True until the first answer (or failure) from every server. */
  loading: boolean;
  /** Per server: the daemon names it is running, from the last good listing. */
  live: Record<string, Set<string>>;
  /** The last failure listing *this* host (rmux-web's own machine). */
  error: string | null;
  /** Per server, whether the web host reached it. */
  reach: Record<string, Reach>;
  sync: SyncStatus;
};

/**
 * Pull the desktop's pushed workspace (`GET /api/sync`) and merge it in. A 404
 * is "no desktop has synced yet" — silent. Nothing in the merge kills anything.
 */
async function pullSync(): Promise<SyncStatus> {
  const checkedAt = Date.now();
  let doc: unknown;
  try {
    doc = await webGetJson<unknown>("/api/sync");
  } catch (e) {
    return { memory: loadMemory(), state: "error", error: e instanceof Error ? e.message : String(e), checkedAt };
  }
  if (doc === null) return { memory: loadMemory(), state: "none", checkedAt };
  if (!isSyncDoc(doc)) {
    return { memory: loadMemory(), state: "error", error: "the desktop sent a document this page does not understand", checkedAt };
  }
  const ws = useWorkspace.getState();
  const result = mergeSync(ws, doc, loadMemory(), loadHidden());
  if (result.changed) {
    ws.applyMobileSync({
      servers: result.servers as Server[],
      projects: result.projects as Project[],
      sessions: result.sessions as unknown as SessionV3[],
      dropped: result.dropped,
    });
  }
  saveMemory(result.memory);
  return { memory: result.memory, state: "ok", checkedAt };
}

/**
 * Keep the phone's list to what the hosts are running (issue #17), merged with
 * what the desktop synced.
 *
 * Each read first pulls `/api/sync` (so rows synced from the desktop are in
 * place before the hosts' answers adopt anything — no rows jumping), then reads
 * `host_sessions` for every server: rmux-web's own machine every 10s, any other
 * server every 10s while it answers. A server the web host **cannot reach** —
 * the desktop syncs servers on a VPN this machine is not on — is retried with
 * backoff (60s doubling to 5 min) rather than every 10s, and is reported per
 * server (`reach`) instead of as a list-wide failure.
 *
 * New sessions are adopted quietly (unless the operator removed them from this
 * list); ended ones are hidden by the list (`liveFilter`), never closed.
 */
export function useLiveSessions(): LiveState & { refresh: () => void; retry: (serverId: string) => void } {
  const [state, setState] = useState<LiveState>({
    loading: true,
    live: {},
    error: null,
    reach: {},
    sync: { memory: loadMemory(), state: "unknown" },
  });
  const reachRef = useRef<Record<string, Reach>>({});
  const kick = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let running = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const read = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        const sync = await pullSync();
        if (stopped) return;
        const ws = useWorkspace.getState();
        // rmux-web's own host is the local target; make sure it has a server row.
        if (!ws.servers.some((sv) => sv.id === "local")) ws.connectServer({});
        const servers = useWorkspace.getState().servers;
        const live: Record<string, Set<string>> = {};
        let error: string | null = null;
        const now = Date.now();
        const hidden = loadHidden();
        await Promise.all(
          servers.map(async (server) => {
            const prev = reachRef.current[server.id];
            // Backing off: not yet due.
            if (server.id !== "local" && prev && !prev.ok && prev.retryAt && prev.retryAt > now) return;
            try {
              const rows = await api.hostSessions(server.target);
              if (!Array.isArray(rows)) throw new Error("the host did not list its sessions");
              if (stopped) return;
              const cur = useWorkspace.getState();
              const local = cur.sessions.map((s) => ({ id: s.id, key: reattachName(s), serverId: cur.serverOf(s.id)?.id ?? "" }));
              const plan = planLiveSync(server.id, local, rows);
              // A row the operator removed from this list stays removed.
              const adopt = plan.adopt.filter((a) => !hidden.has(hiddenKey(server.id, a.hostName)));
              if (adopt.length) cur.adoptServerSessionsQuietly(server.id, adopt);
              // Which of them the host has hibernated — shown on the row.
              useWorkspace.getState().markHibernated(server.id, rows.filter((r) => r.hibernated).map((r) => r.name));
              live[server.id] = plan.live;
              reachRef.current[server.id] = { ok: true };
            } catch (e) {
              const message = e instanceof Error ? e.message : String(e);
              if (server.id === "local") {
                error = message;
                reachRef.current[server.id] = { ok: false, error: message };
              } else {
                const backoff = prev && !prev.ok && prev.backoff ? Math.min(prev.backoff * 2, BACKOFF_MAX_MS) : BACKOFF_FIRST_MS;
                reachRef.current[server.id] = { ok: false, error: message, backoff, retryAt: Date.now() + backoff };
              }
            }
          }),
        );
        if (stopped) return;
        // Forget servers that left the workspace.
        const ids = new Set(useWorkspace.getState().servers.map((s) => s.id));
        for (const id of Object.keys(reachRef.current)) if (!ids.has(id)) delete reachRef.current[id];
        setState((prev) => ({
          loading: false,
          // A server whose listing failed keeps its last good answer.
          live: { ...prev.live, ...live },
          error,
          reach: { ...reachRef.current },
          sync: sync.state === "error" ? { ...sync, memory: prev.sync.memory } : sync,
        }));
      } finally {
        running = false;
        if (again && !stopped) {
          again = false;
          void read();
        }
      }
    };

    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (!document.hidden) await read();
        if (!stopped) schedule();
      }, POLL_MS);
    };
    const onVisible = () => {
      if (!document.hidden) void read();
    };
    kick.current = () => void read();

    // The first read is waited for at most this long before the list shows
    // what it has — long enough that rows synced or adopted from the answer
    // arrive before the list paints, short enough that a slow host does not
    // hold the seeded rows back.
    const hold = setTimeout(() => setState((prev) => (prev.loading ? { ...prev, loading: false } : prev)), FIRST_READ_HOLD_MS);
    void read().then(() => !stopped && schedule());
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      kick.current = () => {};
      clearTimeout(timer);
      clearTimeout(hold);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  /** Read everything again now (after adding a server or a session). */
  const refresh = useCallback(() => kick.current(), []);
  /** Try an unreachable server again now, ignoring its backoff. */
  const retry = useCallback((serverId: string) => {
    const prev = reachRef.current[serverId];
    if (prev && !prev.ok) reachRef.current[serverId] = { ...prev, retryAt: 0 };
    kick.current();
  }, []);

  return { ...state, refresh, retry };
}
