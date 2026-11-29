/**
 * The phone's half of desktop → phone sync: merge a document the desktop pushed
 * (`GET /api/sync`) into the phone's own workspace.
 *
 * Pure — the store applies the result (`applyMobileSync`) and `live.ts` fetches
 * the document — so `ui/mobile-sync-check.ts` proves every rule without a host:
 *
 *     node --experimental-strip-types ui/mobile-sync-check.ts
 *
 * The rules, and why:
 *
 * - **Servers are added by id, never replaced, and `local` is never touched.**
 *   The desktop already remapped the web host to `local`; the phone's own row
 *   for it is the authority on how to reach it.
 * - **Projects and sessions are added or updated by id, the synced fields win.**
 *   A rename or a model profile chosen on the desktop is the newer fact. Only
 *   what is the phone's own runtime bookkeeping survives: `wakes` (a remount
 *   counter) and `hibernated` (mirrored from the host by the live poll).
 * - **Nothing here kills.** A row leaves the phone's *list*; the session keeps
 *   running on its host. Every removal the result names goes through a
 *   non-killing path (`detachSession`).
 * - **A duplicate is the phone's adopted copy, never the phone's own work.**
 *   The live poll adopts whatever a host runs (`hostName` set); once the desktop
 *   syncs the same daemon under its own id, the adopted copy is dropped. A
 *   session the phone *created* (no `hostName`, never synced) is never dropped —
 *   the synced twin is skipped instead, so one daemon still has one row.
 * - **A synced row that disappears from a later document leaves the list.** The
 *   ids that came from sync are remembered (`SyncMemory`, `rmux.mobile.sync`),
 *   so the phone can tell "the desktop stopped listing it" from "the phone made
 *   it", and only ever removes the former.
 * - **Rows the operator removed from this list stay removed** (`hidden`, keyed
 *   by server and daemon name): otherwise the next sync — or the next live poll —
 *   would put a detached row straight back.
 */

export type TargetLike = { host?: string; user?: string; port?: number; identity?: string };
export type SyncServer = { id: string; target: TargetLike; label?: string };
export type SyncProject = { id: string; serverId: string; folder: string; label: string; renamed?: boolean; running?: boolean };
export type SyncSession = {
  id: string;
  projectId: string;
  kind: string;
  name: string;
  hostName?: string;
  wakes?: number;
  hibernated?: boolean;
  [field: string]: unknown;
};

export type SyncDoc = {
  version: 1;
  pushedAt: number;
  from: string;
  laptopOnly: number;
  servers: SyncServer[];
  projects: SyncProject[];
  sessions: SyncSession[];
};

/** What the phone remembers between documents (persisted as JSON). */
export type SyncMemory = {
  /** Ids that arrived by sync — the only ones a later document may remove. */
  sessions: string[];
  projects: string[];
  servers: string[];
  pushedAt?: number;
  from?: string;
  laptopOnly?: number;
  /** Counts in the last document, for the info sheet. */
  counts?: { servers: number; sessions: number };
};

export const EMPTY_MEMORY: SyncMemory = { sessions: [], projects: [], servers: [] };

export type Pool<S extends SyncServer = SyncServer, P extends SyncProject = SyncProject, X extends SyncSession = SyncSession> = {
  servers: readonly S[];
  projects: readonly P[];
  sessions: readonly X[];
};

export type MergeResult = {
  servers: SyncServer[];
  projects: SyncProject[];
  sessions: SyncSession[];
  /** Session ids that left the list (a duplicate, or gone from the document). Nothing is killed. */
  dropped: string[];
  /** Session ids that are new to the phone. */
  added: string[];
  memory: SyncMemory;
  /** False when the pool is unchanged — the caller can skip the store write. */
  changed: boolean;
};

const SEP = "\u0000";

/** The key a removed row is remembered by: its server and its daemon name. */
export const hiddenKey = (serverId: string, daemonName: string): string => `${serverId}${SEP}${daemonName}`;

/**
 * The daemon name a session attaches by. Mirrors `workspace-model.ts`'s
 * `reattachName` exactly (kept here so this module runs under bare Node); the
 * check harness pins the two against each other.
 */
export function daemonName(s: Pick<SyncSession, "id" | "kind" | "hostName">): string {
  if (s.hostName) return s.hostName;
  if (s.kind === "dsh") return `dsh-${s.id}`;
  if (s.kind === "codex") return `codex-${s.id}`;
  return s.kind === "claude" ? `claude-${s.id}` : s.kind === "pi" ? `pi-${s.id}` : s.id;
}

/** Is `value` a well-formed sync document? Anything else is ignored, never merged. */
export function isSyncDoc(value: unknown): value is SyncDoc {
  if (typeof value !== "object" || value === null) return false;
  const d = value as Record<string, unknown>;
  return (
    d.version === 1 &&
    Array.isArray(d.servers) &&
    Array.isArray(d.projects) &&
    Array.isArray(d.sessions) &&
    (d.servers as unknown[]).every((s) => typeof s === "object" && s !== null && typeof (s as SyncServer).id === "string") &&
    (d.projects as unknown[]).every(
      (p) => typeof p === "object" && p !== null && typeof (p as SyncProject).id === "string" && typeof (p as SyncProject).serverId === "string",
    ) &&
    (d.sessions as unknown[]).every(
      (s) =>
        typeof s === "object" &&
        s !== null &&
        typeof (s as SyncSession).id === "string" &&
        typeof (s as SyncSession).projectId === "string" &&
        typeof (s as SyncSession).kind === "string",
    )
  );
}

/** Drop `undefined` fields so an unchanged merge compares equal. */
function clean<T extends Record<string, unknown>>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function mergeSync(
  local: Pool,
  doc: SyncDoc,
  memory: SyncMemory = EMPTY_MEMORY,
  hidden: ReadonlySet<string> = new Set(),
): MergeResult {
  const prevSessions = new Set(memory.sessions);
  const prevProjects = new Set(memory.projects);
  const prevServers = new Set(memory.servers);

  // ── servers: add by id; `local` and existing rows are never replaced ──────
  const servers: SyncServer[] = [...local.servers];
  const serverIds = new Set(servers.map((s) => s.id));
  const docServers = new Set<string>();
  for (const sv of doc.servers) {
    docServers.add(sv.id);
    if (sv.id === "local" || serverIds.has(sv.id)) continue;
    servers.push({ id: sv.id, target: { ...(sv.target ?? {}) } });
    serverIds.add(sv.id);
  }

  // ── projects: add or update by id; synced fields win ──────────────────────
  const projects: SyncProject[] = local.projects.map((p) => ({ ...p }));
  const projectAt = new Map(projects.map((p, i) => [p.id, i]));
  const docProjects = new Set<string>();
  for (const p of doc.projects) {
    // A project on a server the phone cannot name would be unreachable.
    if (!serverIds.has(p.serverId)) continue;
    docProjects.add(p.id);
    const at = projectAt.get(p.id);
    if (at === undefined) {
      projectAt.set(p.id, projects.length);
      projects.push(clean({ ...p }));
    } else {
      projects[at] = clean({ ...projects[at]!, ...p });
    }
  }
  const serverOfProject = new Map(projects.map((p) => [p.id, p.serverId]));

  // ── sessions ──────────────────────────────────────────────────────────────
  const dropped = new Set<string>();
  const added: string[] = [];
  const docSessionIds = new Set(doc.sessions.map((s) => s.id));

  // The phone's own rows by (server, daemon name), to find twins.
  const keyOf = (s: SyncSession) => `${serverOfProject.get(s.projectId) ?? ""}${SEP}${daemonName(s)}`;
  const localByKey = new Map<string, SyncSession>();
  for (const s of local.sessions) localByKey.set(keyOf(s), s);

  const sessions: SyncSession[] = local.sessions.map((s) => ({ ...s }));
  const sessionAt = new Map(sessions.map((s, i) => [s.id, i]));
  const syncedNow: string[] = [];

  for (const synced of doc.sessions) {
    const serverId = serverOfProject.get(synced.projectId);
    if (!serverId || !docProjects.has(synced.projectId)) continue;
    const key = `${serverId}${SEP}${daemonName(synced)}`;
    if (hidden.has(key)) continue;

    const at = sessionAt.get(synced.id);
    if (at !== undefined) {
      // Same id: update. The phone keeps only its own runtime bookkeeping.
      const mine = sessions[at]!;
      sessions[at] = clean({ ...synced, wakes: mine.wakes, hibernated: mine.hibernated ?? synced.hibernated });
      syncedNow.push(synced.id);
      continue;
    }

    const twin = localByKey.get(key);
    if (twin && twin.id !== synced.id && !docSessionIds.has(twin.id)) {
      const phoneMade = !twin.hostName && !prevSessions.has(twin.id);
      if (phoneMade) continue; // never touch the phone's own work; skip the twin
      dropped.add(twin.id); // the phone's adopted copy of the same daemon
    }
    sessionAt.set(synced.id, sessions.length);
    sessions.push(clean({ ...synced, wakes: undefined }));
    added.push(synced.id);
    syncedNow.push(synced.id);
  }

  // A synced-origin row the document no longer lists leaves the list.
  for (const s of sessions) {
    if (prevSessions.has(s.id) && !docSessionIds.has(s.id)) dropped.add(s.id);
  }

  const keptSessions = sessions.filter((s) => !dropped.has(s.id));

  // Synced-origin projects and servers that vanished, once nothing is left in them.
  const usedProjects = new Set(keptSessions.map((s) => s.projectId));
  const keptProjects = projects.filter((p) => !(prevProjects.has(p.id) && !docProjects.has(p.id) && !usedProjects.has(p.id)));
  const usedServers = new Set(keptProjects.map((p) => p.serverId));
  const keptServers = servers.filter(
    (sv) => sv.id === "local" || !(prevServers.has(sv.id) && !docServers.has(sv.id) && !usedServers.has(sv.id)),
  );

  const nextMemory: SyncMemory = {
    sessions: syncedNow,
    projects: [...docProjects],
    servers: [...docServers].filter((id) => id !== "local"),
    pushedAt: typeof doc.pushedAt === "number" ? doc.pushedAt : undefined,
    from: typeof doc.from === "string" ? doc.from : undefined,
    laptopOnly: typeof doc.laptopOnly === "number" ? doc.laptopOnly : 0,
    counts: { servers: doc.servers.length, sessions: doc.sessions.length },
  };

  const changed =
    !same(keptServers, local.servers) || !same(keptProjects, local.projects) || !same(keptSessions, local.sessions);

  return {
    servers: keptServers,
    projects: keptProjects,
    sessions: keptSessions,
    dropped: [...dropped].filter((id) => local.sessions.some((s) => s.id === id)),
    added,
    memory: nextMemory,
    changed,
  };
}

// ── storage (try/catch: a full or disabled localStorage never breaks the list) ──

export const SYNC_KEY = "rmux.mobile.sync";
export const HIDDEN_KEY = "rmux.mobile.hidden";
/** The hidden set is bounded — it shares the quota the session list lives in. */
const HIDDEN_CAP = 300;

type Store = Pick<Storage, "getItem" | "setItem">;
const store = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function loadMemory(s: Store | null = store()): SyncMemory {
  try {
    const raw = s?.getItem(SYNC_KEY);
    if (!raw) return EMPTY_MEMORY;
    const m = JSON.parse(raw) as Partial<SyncMemory>;
    return {
      ...m,
      sessions: Array.isArray(m.sessions) ? m.sessions.filter((x) => typeof x === "string") : [],
      projects: Array.isArray(m.projects) ? m.projects.filter((x) => typeof x === "string") : [],
      servers: Array.isArray(m.servers) ? m.servers.filter((x) => typeof x === "string") : [],
    };
  } catch {
    return EMPTY_MEMORY;
  }
}

export function saveMemory(m: SyncMemory, s: Store | null = store()): void {
  try {
    s?.setItem(SYNC_KEY, JSON.stringify(m));
  } catch {
    // The merge already happened; only the memory of it is lost.
  }
}

export function loadHidden(s: Store | null = store()): Set<string> {
  try {
    const raw = s?.getItem(HIDDEN_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Remember (or forget) that the operator removed this row from the list. */
export function setHidden(key: string, hide: boolean, s: Store | null = store()): void {
  const list = [...loadHidden(s)].filter((k) => k !== key);
  if (hide) list.push(key);
  try {
    s?.setItem(HIDDEN_KEY, JSON.stringify(list.slice(-HIDDEN_CAP)));
  } catch {
    // Unwritable storage: the row may come back on the next poll.
  }
}
