import type { TargetRef } from "./api";
import { projectId, type Project, type Server, type ServerId, type SessionV3 } from "./workspace-model.ts";

/**
 * Desktop → rmux-web sync — the **pure** half: what the desktop writes to a web
 * host's `<data dir>/sync.json` (served as `GET /api/sync`). `web-sync.ts`
 * drives it; `ui/web-sync-check.ts` pins it.
 *
 * The phone reads this document, so its shape is a contract:
 *
 * - The server that *is* the web host becomes `"local"` with target `{}` — on
 *   the web host, "local" means itself. Its projects' `serverId` is rewritten
 *   to `"local"`, and their ids re-derived (`projectId("local", folder)`) with
 *   each session's `projectId` following, so an id still means what
 *   `projectId` says it means on the other side.
 * - The desktop's own `"local"` server (the laptop) is left out, with its
 *   projects and sessions — the web host cannot reach the laptop. They are
 *   counted in `laptopOnly` so the phone can say so rather than look empty.
 * - Entities are the desktop's persisted ones, passed through. Runtime state
 *   lives in separate maps in the store (`runtime`, `live`, `buffers`) and is
 *   never read here. A chosen key file (`target.identity`) is dropped: it is a
 *   path on the laptop and means nothing on the web host.
 */

export const LOCAL: ServerId = "local";

export type SyncServer = { id: string; target: TargetRef; label?: string };

export type SyncDoc = {
  version: 1;
  /** ms since epoch. */
  pushedAt: number;
  /** The desktop machine's name — display only. */
  from: string;
  /** Desktop sessions on the laptop itself, which the web host cannot reach. */
  laptopOnly: number;
  servers: SyncServer[];
  projects: Project[];
  sessions: SessionV3[];
};

export type SyncPool = {
  servers: readonly Server[];
  projects: readonly Project[];
  sessions: readonly SessionV3[];
};

function portable(target: TargetRef): TargetRef {
  const out: TargetRef = {};
  if (target.host) out.host = target.host;
  if (target.user) out.user = target.user;
  if (target.port !== undefined && target.port !== null) out.port = target.port;
  return out;
}

/** The document for the web host whose desktop server id is `webServerId`. */
export function buildSyncDoc(pool: SyncPool, webServerId: ServerId, from: string, pushedAt: number): SyncDoc {
  const servers: SyncServer[] = [];
  for (const s of pool.servers) {
    if (s.id === LOCAL) continue;
    const label = (s as Server & { label?: unknown }).label;
    const entry: SyncServer =
      s.id === webServerId ? { id: LOCAL, target: {} } : { id: s.id, target: portable(s.target) };
    if (typeof label === "string") entry.label = label;
    servers.push(entry);
  }

  const laptopProjects = new Set<string>();
  const renamed = new Map<string, string>();
  const projects: Project[] = [];
  for (const p of pool.projects) {
    if (p.serverId === LOCAL) {
      laptopProjects.add(p.id);
      continue;
    }
    if (p.serverId === webServerId) {
      const id = projectId(LOCAL, p.folder);
      renamed.set(p.id, id);
      projects.push({ ...p, id, serverId: LOCAL });
    } else {
      projects.push({ ...p });
    }
  }

  let laptopOnly = 0;
  const sessions: SessionV3[] = [];
  for (const s of pool.sessions) {
    if (laptopProjects.has(s.projectId)) {
      laptopOnly += 1;
      continue;
    }
    const moved = renamed.get(s.projectId);
    sessions.push(moved ? { ...s, projectId: moved } : { ...s });
  }

  return { version: 1, pushedAt, from, laptopOnly, servers, projects, sessions };
}

/** What decides "nothing changed": the document without its timestamp. */
export function syncFingerprint(doc: SyncDoc): string {
  return JSON.stringify({ ...doc, pushedAt: 0 });
}

/**
 * The inverse of [`buildSyncDoc`]'s web-host rewrite, for a **second desktop**
 * pulling the hub's merged workspace.
 *
 * Every desktop that syncs to the same web host rewrote that host's server to
 * `"local"` (so a phone *on* the host reads it as itself). A second desktop
 * reaches that host as an ordinary server with its own id, so before it can fold
 * the pulled document into its workspace it must map `"local"` back to that
 * server's real id and re-derive the project ids that followed — otherwise the
 * hub's projects would land under a phantom `"local"` server the desktop cannot
 * open. Servers/sessions on *other* hosts pass through unchanged; their ids
 * already match across the operator's machines.
 */
export function absorbPeerDoc(doc: SyncDoc, webServerId: ServerId): SyncDoc {
  if (webServerId === LOCAL) return doc; // nothing to reverse
  const servers: SyncServer[] = doc.servers.map((s) => (s.id === LOCAL ? { ...s, id: webServerId } : s));
  const renamed = new Map<string, string>();
  const projects: Project[] = doc.projects.map((p) => {
    if (p.serverId !== LOCAL) return p;
    const id = projectId(webServerId, p.folder);
    renamed.set(p.id, id);
    return { ...p, id, serverId: webServerId };
  });
  const sessions: SessionV3[] = doc.sessions.map((s) => {
    const moved = renamed.get(s.projectId);
    return moved ? { ...s, projectId: moved } : s;
  });
  return { ...doc, servers, projects, sessions };
}
