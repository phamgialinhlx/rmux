import { create } from "zustand";

import { isTauri, webSyncApi, api, type TargetRef } from "./api";
import { isPrimaryWindow } from "./window-scope";
import { useWorkspace } from "./workspace";
import type { Server, ServerId } from "./workspace-model";
import { buildSyncDoc, syncFingerprint, LOCAL } from "./web-sync-model";

/**
 * Desktop → rmux-web sync: keep every web host's copy of this workspace, its
 * model profiles and its SSH reach up to date, continuously.
 *
 * A browser's session list is its own `localStorage`, so a session started on
 * the laptop never appeared on the phone. Here the desktop finds the servers
 * that run rmux-web (`~/.rmux-web/token` exists), writes them the workspace as
 * `sync.json` (`web-sync-model.ts` is the format), delivers the model-profile
 * store, and lets each web host's own key into every other server so the phone
 * can actually open what it lists. See `crates/rmux-app/src/web_sync.rs`.
 *
 * Desktop only and primary window only — every extra window would otherwise
 * push the same document over the same connections. Nothing here throws out of
 * its loop: an offline server is the ordinary case, and the next change or
 * heartbeat tries again.
 */

const HOSTS_KEY = "rmux.webSync.hosts";
const AUTH_KEY = "rmux.webSync.authorized";

/** After startup's own SSH work (agents, status streams) has gone first. */
const START_DELAY_MS = 10_000;
const DEBOUNCE_MS = 3_000;
const HEARTBEAT_MS = 60_000;
/** A heartbeat with nothing new still refreshes `pushedAt`, at most this often. */
const REFRESH_MS = 5 * 60_000;
const REPROBE_MS = 60 * 60_000;

export type WebSyncHostStatus = {
  label: string;
  lastPushAt?: number;
  lastProfilesAt?: number;
  lastError?: string;
};

/** Per web host (desktop server id), for a later UI to show. */
export const useWebSync = create<{ hosts: Record<ServerId, WebSyncHostStatus> }>(() => ({ hosts: {} }));

export function webSyncStatus(): Record<ServerId, WebSyncHostStatus> {
  return useWebSync.getState().hosts;
}

function note(id: ServerId, label: string, patch: Partial<WebSyncHostStatus>) {
  useWebSync.setState((s) => ({ hosts: { ...s.hosts, [id]: { ...s.hosts[id], label, ...patch } } }));
}

type ProbeCache = Record<ServerId, { web: boolean; at: number }>;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === "object" ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // A full or disabled localStorage must never stop the app working.
  }
}

const labelOf = (t: TargetRef) => (t.user ? `${t.user}@${t.host}` : (t.host ?? "local"));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function startWebSync(): () => void {
  if (!isTauri() || !isPrimaryWindow()) return () => {};

  let stopped = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let debounce: ReturnType<typeof setTimeout> | undefined;

  const probes: ProbeCache = readJson<ProbeCache>(HOSTS_KEY, {});
  const authorized: Record<ServerId, string[]> = readJson(AUTH_KEY, {});
  /** Per web host: the last document successfully pushed, and when. */
  const pushed: Record<ServerId, { fingerprint: string; at: number }> = {};
  const profilesPushed: Record<ServerId, string> = {};
  const busy = new Set<string>();
  const again = new Set<string>();

  const sshServers = (): Server[] => useWorkspace.getState().servers.filter((s) => s.id !== LOCAL && !!s.target.host);
  const webHosts = (): Server[] => sshServers().filter((s) => probes[s.id]?.web);

  /** Run `job` for `key` one at a time; a request during a run reruns it once after. */
  async function exclusive(key: string, job: () => Promise<void>) {
    if (busy.has(key)) {
      again.add(key);
      return;
    }
    busy.add(key);
    try {
      do {
        again.delete(key);
        await job().catch((e) => console.warn(`web sync: ${key}:`, e));
      } while (again.has(key) && !stopped);
    } finally {
      busy.delete(key);
    }
  }

  async function probe(force: boolean) {
    const now = Date.now();
    for (const s of sshServers()) {
      if (stopped) return;
      const cached = probes[s.id];
      if (!force && cached && now - cached.at < REPROBE_MS) continue;
      try {
        probes[s.id] = { web: await webSyncApi.webHostProbe(s.target), at: Date.now() };
        writeJson(HOSTS_KEY, probes);
      } catch {
        // Offline: left unprobed, tried again on the next sweep.
      }
    }
  }

  async function pushDoc(web: Server, heartbeat: boolean) {
    const ws = useWorkspace.getState();
    const doc = buildSyncDoc(ws, web.id, "desktop", Date.now());
    const fingerprint = syncFingerprint(doc);
    const last = pushed[web.id];
    if (last && last.fingerprint === fingerprint && (!heartbeat || Date.now() - last.at < REFRESH_MS)) return;
    try {
      await webSyncApi.webSyncPush(web.target, doc);
      pushed[web.id] = { fingerprint, at: doc.pushedAt };
      note(web.id, labelOf(web.target), { lastPushAt: doc.pushedAt, lastError: undefined });
    } catch (e) {
      note(web.id, labelOf(web.target), { lastError: errText(e) });
      throw e;
    }
  }

  async function pushProfiles(web: Server) {
    // The redacted view: enough to notice a change, never a credential.
    const hash = JSON.stringify(await api.modelProfiles());
    if (profilesPushed[web.id] === hash) return;
    try {
      await webSyncApi.webSyncProfiles(web.target);
      profilesPushed[web.id] = hash;
      note(web.id, labelOf(web.target), { lastProfilesAt: Date.now() });
    } catch (e) {
      note(web.id, labelOf(web.target), { lastError: errText(e) });
      throw e;
    }
  }

  async function authorize(web: Server) {
    const done = new Set(authorized[web.id] ?? []);
    const todo = sshServers().filter((s) => s.id !== web.id && !done.has(s.id));
    if (todo.length === 0) return;
    const results = await webSyncApi.webSyncAuthorize(
      web.target,
      todo.map((s) => s.target),
    );
    // One result per server, in order.
    results.forEach((r, i) => {
      const server = todo[i];
      if (!server) return;
      if (r.ok || r.skipped) done.add(server.id);
      else console.warn(`web sync: authorizing ${labelOf(web.target)} on ${r.server}: ${r.error ?? "failed"}`);
    });
    authorized[web.id] = [...done];
    writeJson(AUTH_KEY, authorized);
  }

  const syncDocs = (heartbeat: boolean) => {
    for (const web of webHosts()) void exclusive(`doc:${web.id}`, () => pushDoc(web, heartbeat));
  };
  const syncProfiles = () => {
    for (const web of webHosts()) void exclusive(`profiles:${web.id}`, () => pushProfiles(web));
  };
  const syncAuth = () => {
    for (const web of webHosts()) void exclusive(`auth:${web.id}`, () => authorize(web));
  };

  async function sweep(force: boolean) {
    await exclusive("probe", () => probe(force));
    if (stopped) return;
    syncDocs(false);
    syncProfiles();
    syncAuth();
  }

  timers.push(setTimeout(() => void sweep(false), START_DELAY_MS));
  const heartbeat = setInterval(() => {
    syncDocs(true);
    syncProfiles();
  }, HEARTBEAT_MS);
  const reprobe = setInterval(() => void sweep(true), REPROBE_MS);

  const unsubscribe = useWorkspace.subscribe((state, previous) => {
    if (
      state.servers === previous.servers &&
      state.projects === previous.projects &&
      state.sessions === previous.sessions
    ) {
      return;
    }
    const serversChanged = state.servers !== previous.servers;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (stopped) return;
      // A new server is probed (it may be a web host) and authorised on every
      // web host; otherwise only the documents need refreshing.
      if (serversChanged) void sweep(false);
      else syncDocs(false);
    }, DEBOUNCE_MS);
  });

  return () => {
    stopped = true;
    unsubscribe();
    if (debounce) clearTimeout(debounce);
    for (const t of timers) clearTimeout(t);
    clearInterval(heartbeat);
    clearInterval(reprobe);
  };
}
