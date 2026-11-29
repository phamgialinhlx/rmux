import { useEffect, useSyncExternalStore } from "react";

import { api, hasBackend, type GitBranch } from "./api";
import { useWorkspace } from "./workspace";
import type { ServerId } from "./workspace-model";

/**
 * The branch line under each space (project) in the sidebar.
 *
 * ## Light, and never the thing that opens a connection
 *
 * One `git_branch` per project, on two triggers only: when a project comes into
 * focus, and every 30s for projects whose server is **already connected**. A
 * server the operator disconnected stays disconnected — `git_branch` resolves a
 * target and would happily dial it, and a sidebar that re-opens a connection
 * the operator just closed is the "server that refuses to disconnect" bug in a
 * new place (see "Disconnecting a server" in CLAUDE.md).
 *
 * "Connected" is read from what the app is already doing, not asked for: the
 * local machine always is, and a remote one is when at least one of its
 * sessions holds a live handle. After an explicit Disconnect the handles that
 * existed at that moment stop counting; a *new* one (a pane reattaching, which
 * reconnects on its own) is the evidence it is back.
 *
 * ## Absent means absent
 *
 * `null` is "not a git repository" — an answer, shown as no second line. A
 * failure is remembered as nothing at all, so a host that cannot run git does
 * not get an invented branch, and the next poll tries again.
 */

const POLL_MS = 30_000;

/**
 * How many branch polls may run at once.
 *
 * The fan-out below used to fire `refresh` for **every** space in one tick, with
 * no cap. On a machine with a dozen-plus spaces — several of them on
 * iCloud/Google Drive paths where `git status` is slow or hangs — that launches a
 * dozen-plus login shells simultaneously, and the slow ones pile up until the app
 * is visibly laggy (measured: the main process spiking to 35% CPU with sixteen
 * poll shells accumulating). A small cap turns the thundering herd into a trickle
 * — the sidebar is a background indicator, so it costs nothing to let it fill in
 * over a few hundred milliseconds instead of all at once.
 */
const MAX_CONCURRENT = 3;

/**
 * A poll that takes longer than this is on a slow or network-backed filesystem
 * (an iCloud or Google Drive folder, a stale mount). It is backed off to
 * `SLOW_POLL_MS` so it stops dominating every tick — the branch line on a folder
 * nobody is actively committing to does not need refreshing every 30s, and a
 * `git status` that takes seconds is the whole reason the app felt stuck.
 */
const SLOW_MS = 1_500;
const SLOW_POLL_MS = 5 * 60_000;

type Entry = { value: GitBranch | null; at: number };

let branches: Record<string, Entry> = {};
const listeners = new Set<() => void>();
const inFlight = new Set<string>();
/** When each project was last polled, and whether it read as slow last time. */
const lastPolled = new Map<string, number>();
const slow = new Set<string>();

function publish(projectId: string, value: GitBranch | null) {
  branches = { ...branches, [projectId]: { value, at: Date.now() } };
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Every known branch line, by project id. Stable between changes. */
export function useBranches(): Record<string, Entry> {
  return useSyncExternalStore(subscribe, () => branches, () => branches);
}

/** For tests and harnesses: set a project's branch line directly. */
export function setBranchForProject(projectId: string, value: GitBranch | null) {
  publish(projectId, value);
}

// ── connection gate ──────────────────────────────────────────────────────────

/** Live handles present when the operator pressed Disconnect, per server. */
const disconnectedWith = new Map<ServerId, Set<string>>();

/** Called by the sidebar's Disconnect, so polling stops for that server. */
export function markDisconnected(serverId: ServerId) {
  const s = useWorkspace.getState();
  const handles = new Set(
    s.sessions
      .filter((x) => s.projectOf(x.id)?.serverId === serverId)
      .flatMap((x) => (s.live[x.id] ? [s.live[x.id]!] : [])),
  );
  disconnectedWith.set(serverId, handles);
}

/** Whether polling this server could not be what opens a connection to it. */
export function isServerConnected(serverId: ServerId): boolean {
  const s = useWorkspace.getState();
  const server = s.servers.find((x) => x.id === serverId);
  if (!server) return false;
  if (!server.target.host) return true; // the local machine
  const handles = s.sessions
    .filter((x) => s.projectOf(x.id)?.serverId === serverId)
    .flatMap((x) => (s.live[x.id] ? [s.live[x.id]!] : []));
  if (handles.length === 0) return false;
  const before = disconnectedWith.get(serverId);
  if (!before) return true;
  if (handles.some((h) => !before.has(h))) {
    // Something reattached since — the connection is back by the app's own doing.
    disconnectedWith.delete(serverId);
    return true;
  }
  return false;
}

async function refresh(projectId: string) {
  if (inFlight.has(projectId)) return;
  // A *global* cap, not just per-tick: a 30s tick can fire while the previous
  // one is still draining slow cloud-folder polls, and without this the worker
  // pools stack until every folder is marked slow. The count of live polls must
  // never exceed MAX_CONCURRENT no matter how many ticks overlap. The focused
  // project is exempt — the operator is looking at it, and it is a single poll.
  if (inFlight.size >= MAX_CONCURRENT && projectId !== useWorkspace.getState().layout.activeProject) {
    return;
  }
  const s = useWorkspace.getState();
  const project = s.projects.find((p) => p.id === projectId);
  // The adopted-sessions bucket is not a folder.
  if (!project || project.running) return;
  if (!isServerConnected(project.serverId)) return;
  inFlight.add(projectId);
  const started = Date.now();
  try {
    publish(projectId, await api.gitBranch(s.targetOfProject(projectId), project.folder));
  } catch {
    // Not a measurement; leave whatever was last known and try on the next tick.
  } finally {
    inFlight.delete(projectId);
    lastPolled.set(projectId, Date.now());
    // Remember a slow folder so the scheduler backs it off (see `due`).
    if (Date.now() - started >= SLOW_MS) slow.add(projectId);
    else slow.delete(projectId);
  }
}

/** A project is due for a poll unless a recent one covers it — and a folder that
 *  read as slow last time is due far less often. */
function due(projectId: string): boolean {
  const last = lastPolled.get(projectId);
  if (last === undefined) return true;
  const interval = slow.has(projectId) ? SLOW_POLL_MS : POLL_MS;
  return Date.now() - last >= interval;
}

/**
 * Poll a list of projects with a hard concurrency cap, so a tick never launches
 * more than [`MAX_CONCURRENT`] git processes at once. A fixed pool of workers
 * drains a shared cursor; a worker that finishes picks up the next project rather
 * than everything starting together.
 */
async function pollBounded(ids: string[]): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      if (id !== undefined) await refresh(id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, ids.length) }, worker));
}

/**
 * Run the poll while the sidebar is showing branch lines. `enabled` is in the
 * dependency list so switching the sidebar back to its full width restarts it.
 */
export function useBranchPoll(enabled: boolean) {
  const activeProject = useWorkspace((s) => s.layout.activeProject);

  useEffect(() => {
    // The focused project is refreshed promptly (ignoring the slow backoff —
    // the operator is looking at it), but still through the in-flight guard.
    if (!enabled || !hasBackend() || !activeProject) return;
    void refresh(activeProject);
  }, [enabled, activeProject]);

  useEffect(() => {
    if (!enabled || !hasBackend()) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      // Only the projects actually due, and at most MAX_CONCURRENT at a time —
      // never the whole list fanned out in one burst (the lag this fixes).
      const ids = useWorkspace.getState().projects.map((p) => p.id).filter(due);
      void pollBounded(ids);
    };
    tick();
    const timer = window.setInterval(tick, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled]);
}
