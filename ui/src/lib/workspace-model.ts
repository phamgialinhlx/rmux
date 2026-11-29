import type { TargetRef } from "./api";

/**
 * The v3 workspace domain: **Server → Project → Session (kind)**.
 *
 * This replaces the flat `Session[]` model (`sessions.ts`, `rmux.workspace.v2`),
 * where one fused `Session` carried a target, a folder, one Claude conversation
 * and a bag of terminal tabs. Here those are separate entities:
 *
 * - a **Server** is a connection identity (`TargetRef`), the local machine
 *   included — it is `TargetId` promoted into the UI;
 * - a **Project** is an absolute folder on a Server;
 * - a **Session** has a `kind` — `terminal` or `claude` — and the two are full
 *   peers under a Project.
 *
 * See `references/server-redesign/` (glossary + ADR-001/002) for the reasoning.
 *
 * **This module is pure and has no runtime imports** (the `TargetRef` import is
 * type-only and erased). Keep it that way: the store and the migration test both
 * depend on it, and a runtime import would boot the Zustand store as a side
 * effect of the test.
 */

/** NUL — the one byte a host, user or folder name cannot contain, so joining on
 *  it makes ids that no printable path can forge (same reason `groupKey` uses
 *  it in `session-groups.ts`). */
const SEP = "\u0000";

export type ServerId = string;
export type ProjectId = string;

export type Server = {
  /** Derived from the target — see `serverId`. `"local"` for the local machine. */
  id: ServerId;
  target: TargetRef;
};

export type Project = {
  /** Derived from `(serverId, folder)` — see `projectId`. */
  id: ProjectId;
  serverId: ServerId;
  /** The absolute folder. This *is* the Project's identity. */
  folder: string;
  /** Display name; the folder basename by default. */
  label: string;
  /** Latches once the operator renames it, so `label` stops tracking basename. */
  renamed?: boolean;
  /**
   * A holder for sessions adopted from the host, not a folder anyone chose.
   *
   * A session already running on a server has a working directory rmux did not
   * pick and may never have seen — it could have been started from another
   * machine. It still needs *somewhere* in the tree, so it gets a synthetic
   * project rather than being forced into an unrelated real one.
   *
   * Marked rather than inferred from the folder: guessing "a project at `~` is
   * the running bucket" would stamp this flag onto a real project someone
   * genuinely opened at their home directory, which is a common thing to do.
   */
  running?: boolean;
};

/**
 * `dsh` is DeepSeek Harness: its UI is a Web UI, so its pane is a webview over a
 * loopback forward rather than a terminal (`DshSessionPane`, `docs/dsh.md`).
 */
export type SessionKind = "terminal" | "claude" | "pi" | "dsh" | "codex";

/** Runtime attention state. Claude-only in v1 (a terminal is always `idle`). */
export type SessionStatus = "waiting" | "working" | "idle";

/**
 * A Session under a Project. `kind` discriminates; the Claude-only fields are
 * absent on a terminal. Shared fields (`status`, `error`) are runtime and live
 * in the store, not in the persisted shape — same split as the v2 `Session`.
 */
export type SessionV3 = {
  id: string;
  projectId: ProjectId;
  kind: SessionKind;
  name: string;
  renamed?: boolean;
  /**
   * Taken off the grid but **still running** on the host (issue #6). No pane
   * shows it and `normalizeLayout` does not give it one back; the rail still
   * lists it, and opening it from there clears the flag and gives it a tab.
   */
  hidden?: boolean;

  /**
   * The daemon session name to attach to **verbatim**, for adopted sessions.
   *
   * Normally the host name is derived from the id (`reattachName`), which works
   * because this machine minted that id when it created the session. A session
   * adopted from the host was named by whoever started it — possibly another
   * machine, possibly weeks ago — so there is no derivation that recovers it.
   *
   * Every attach path must prefer this over `reattachName`, or adopting a
   * session **starts a second one** beside the one it meant to join: same host,
   * same folder, a fresh shell under a minted name, and the original still
   * running detached where nothing points at it.
   */
  hostName?: string;

  /**
   * The app session id of the session whose agent spawned this one on the host
   * (`rmux spawn`, recorded in `~/.rmux/children.json`). Display only — the
   * sidebar's `↳ parent` — and optional, so every session saved before it
   * existed simply has no parent. A parent that has since been closed leaves a
   * dangling id, which reads as "no parent" rather than an error.
   */
  parentId?: string;

  /**
   * A resume-cwd override — **pi resume: run in the conversation's own
   * directory.** pi stores and locates its sessions under a cwd-encoded dir, so
   * a resumed conversation must be launched in the same cwd it recorded. Absent
   * for a fresh session, which uses its project's folder instead.
   */
  cwd?: string;

  /**
   * Ask this session's transport to minimise echo latency (Session Settings ›
   * TRANSPORT).
   *
   * **Absent means "follow the app-wide default"** (Settings › Connections › DEFAULT
   * TRANSPORT, `lib/transport-default.ts`), which is low latency unless the operator
   * chose ssh. It used to mean off, because a low-latency pane keeps a screen rather than
   * a history; the operator has since asked for mosh by default and made that trade once,
   * app-wide. An explicit value here still overrides the default for this session.
   *
   * Kept *with* the session for the same reason the model profile is: which
   * transport a piece of work runs over is a property of that work, and a pane
   * that restarts must come back the way it was launched.
   *
   * Applies to every kind — a Claude or pi pane, a shell, and the companion
   * shell that shares a conversation's id.
   */
  lowLatency?: boolean;

  /**
   * The role (`<project>/.rmux/roles/<name>.md`) a coding agent started this
   * session as, with `rmux spawn --role`. Roles are created and started by
   * agents through the CLI, never from the UI; the app only keeps the name so
   * that restarting the session — to apply a changed model profile — starts it
   * as the same role again (the host re-reads the file, so edits apply too).
   */
  role?: string;

  /**
   * Hibernated on its host: the agent's process was ended to free memory and
   * the host keeps the conversation (`rmux hibernate`). The pane shows WAKE
   * instead of a terminal, and opening the session wakes it — resumed on the
   * same conversation. Mirrored from the host by `hibernate-watch.ts`.
   */
  hibernated?: boolean;
  /**
   * Bumped to start the pane afresh — after a RESTART or a wake. The pane is
   * keyed by it, so a new value remounts the terminal and starts the agent
   * instead of reattaching to a process that has gone.
   */
  wakes?: number;

  // ── claude-only ──────────────────────────────────────────────────────────
  resume?: string;
  fullscreen?: boolean;
  skipPermissions?: boolean;
  modelProfile?: string;
  /**
   * When `modelProfile` names a fallback chain: the member the session is on
   * **now**. The host's daemon switches members on a usage limit (with the app
   * closed too); this mirror is what a restart from the UI resumes on, so a
   * pane never quietly goes back to an account that is already spent.
   */
  activeProfile?: string;
  claudeAccount?: string;
  contextWindow?: number;

  // ── codex-only ───────────────────────────────────────────────────────────
  // `resume` and `modelProfile` above are shared: a Codex session resumes a
  // rollout id and runs under an *OpenAI* profile.
  /**
   * `--dangerously-bypass-approvals-and-sandbox`. The skip-permissions rule
   * exactly: chosen per session at launch, defaulting off, never a stored
   * preference — and kept with the session so a restart comes back the same.
   */
  bypassApprovals?: boolean;
  /** `--sandbox`. Absent is Codex's own default. */
  codexSandbox?: "read-only" | "workspace-write";

  // ── terminal-only ────────────────────────────────────────────────────────
  /**
   * A named program this terminal runs instead of a shell — today only
   * `codex-login` (Session Settings › SIGN IN TO CODEX ON THIS HOST). A purpose,
   * never a command line: the backend owns the one definition of what it runs.
   */
  run?: "codex-login";
};

/** What a grid tile points at. A session is one kind of pane, not the only kind. */
export type PaneRef =
  | { kind: "session"; id: string }
  | { kind: "host"; serverId: ServerId }
  | { kind: "files"; projectId: ProjectId };

export type PersistedV3 = {
  version: 3;
  servers: Server[];
  projects: Project[];
  sessions: SessionV3[];
  /** The grid layout — one entry per cell, `null` for an empty tile. */
  panes: (PaneRef | null)[];
  activeSession: string | null;
  /** Open file paths, now **per project** (were per session). Contents re-read. */
  openPaths: Record<ProjectId, string[]>;
  activePath: Record<ProjectId, string | null>;
};

// ── id derivation (deterministic, so migration and dedup are pure) ───────────

/**
 * A Server's id. Identity is the **ssh alias, never the resolved hostname**
 * (CLAUDE.md invariant), and a differing user or port is a *different*
 * authenticated connection — so all three participate, matching the backend's
 * `SshHostId` and the ControlMaster test that pins "same alias, different user
 * must not share a master".
 */
export function serverId(target: TargetRef): ServerId {
  if (!target.host) return "local";
  return ["ssh", target.host, target.user ?? "", target.port ?? ""].join(SEP);
}

/** A Project's id: its Server plus its folder. */
export function projectId(server: ServerId, folder: string): ProjectId {
  return [server, folder].join(SEP);
}

/**
 * The agent session name a Session reattaches by — **load-bearing**.
 *
 * The daemon holds sessions by this name; getting it wrong orphans running work.
 * The v2 scheme is reproduced exactly: a Claude session is `claude-<id>` (the id
 * is bare, prefixed at use), a terminal's id already carries its `term-` prefix
 * and is used verbatim. Migration therefore preserves ids, and this function
 * yields the identical name it did before the upgrade.
 */
export function mintStem(kind: SessionKind): string {
  // A dsh id is bare like pi's (`reattachName` adds `dsh-`), so its stem must
  // not itself start with `dsh-` or the host name would read `dsh-dsh-…`.
  if (kind === "dsh") return "dshsession";
  // Codex likewise: bare id, `codex-` added at reattach.
  if (kind === "codex") return "codexsession";
  return kind === "claude" ? "session" : kind === "pi" ? "pisession" : "term";
}

export function reattachName(s: Pick<SessionV3, "id" | "kind" | "hostName">): string {
  // An adopted session carries the name the host already knows it by. Deriving
  // one instead would name a session that does not exist, and attaching to a
  // name nothing answers to *creates* it — a second shell beside the one being
  // adopted.
  if (s.hostName) return s.hostName;
  if (s.kind === "dsh") return `dsh-${s.id}`;
  if (s.kind === "codex") return `codex-${s.id}`;
  return s.kind === "claude" ? `claude-${s.id}` : s.kind === "pi" ? `pi-${s.id}` : s.id;
}

/**
 * Is this daemon session a Claude conversation rather than a shell?
 *
 * Decided from the command the daemon reports, because that is the only thing
 * that distinguishes them on the host — an adopted session's *name* was chosen
 * by whoever started it and carries no reliable prefix. Matching `claude` and
 * `claude …` rather than a substring, so a shell that happens to be running
 * `git commit -m "claude"` is still a shell.
 */
export function isClaudeSession(command: string | null | undefined): boolean {
  return programOf(command) === "claude";
}

/** The same test for Codex — `codex` and `codex …`, never a substring. */
export function isCodexSession(command: string | null | undefined): boolean {
  return programOf(command) === "codex";
}

/**
 * The program a daemon command line runs, past a *leading* preamble.
 *
 * rmux's own launch lines put rendering variables first
 * (`CLAUDE_CODE_NO_FLICKER=1 claude …`), and a named credential set prefixes
 * `unset K…; … exec claude`. Skipped, in order and only at the front: `unset …;`
 * statements, `NAME=value` assignments (bare, single- or double-quoted) and
 * `exec`. Anything else ends the preamble, so `echo FOO=1 claude` and
 * `git commit -m "claude"` stay shells.
 */
export function programOf(command: string | null | undefined): string | null {
  if (!command) return null;
  let rest = command.trimStart();
  for (;;) {
    const unset = /^unset(?:\s+[A-Za-z_][A-Za-z0-9_]*)*\s*;\s*/.exec(rest);
    if (unset) { rest = rest.slice(unset[0].length); continue; }
    const assign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s;'"\\])*(?:\s+|$)/.exec(rest);
    if (assign) { rest = rest.slice(assign[0].length); continue; }
    const exec = /^exec(?:\s+|$)/.exec(rest);
    if (exec) { rest = rest.slice(exec[0].length); continue; }
    break;
  }
  const word = /^[^\s;]+/.exec(rest);
  return word ? word[0] : null;
}

/**
 * What kind an adopted daemon session is, from its command. Codex is told apart
 * so adopting one opens a Codex pane — read with Codex's rules, ended like one —
 * rather than a shell that happens to be drawing a TUI.
 */
export function adoptedKind(command: string | null | undefined): "claude" | "codex" | "terminal" {
  return isClaudeSession(command) ? "claude" : isCodexSession(command) ? "codex" : "terminal";
}

/**
 * A drive-letter (`C:\`) or UNC (`\\server\share`) path.
 *
 * The discriminator is deliberately the *prefix*, not the running platform: a
 * remote project is POSIX even when rmux itself runs on Windows, and most
 * projects are remote. Anything absolute-POSIX starts with `/` and is untouched.
 */
const WINDOWS_PATH = /^[a-zA-Z]:[\\/]|^\\\\/;

/**
 * The folder's last component — what a project is labelled by default.
 *
 * **Backslash is a separator only in a path already known to be Windows.** A
 * POSIX filename may contain anything but `/` and NUL, backslash included, so
 * splitting on it unconditionally would rename a remote folder genuinely called
 * `we\ird` — the same reasoning that makes `rmux-fs` use NUL for its records.
 *
 * Splitting on `/` alone was a macOS-shaped assumption: it left a **local**
 * Windows project labelled `C:\Users\me\proj`, in the pane header, the rail row
 * and the deck tile — the full path in every place meant to carry a short name.
 */
export const basename = (path: string): string => {
  const windows = WINDOWS_PATH.test(path);
  const trailing = windows ? /[\\/]+$/ : /\/+$/;
  const separator = windows ? /[\\/]+/ : /\/+/;
  return path.replace(trailing, "").split(separator).filter(Boolean).pop() ?? path;
};

// ── migration v2 → v3 ────────────────────────────────────────────────────────

/** The v2 persisted shape we read from `rmux.workspace.v2` (structural, so this
 *  module need not import the v2 store). */
export type PersistedV2 = {
  sessions: Array<{
    id: string;
    name: string;
    renamed?: boolean;
    target: TargetRef;
    folder: string;
    resume?: string;
    fullscreen?: boolean;
    skipPermissions?: boolean;
    modelProfile?: string;
    claudeAccount?: string;
    contextWindow?: number;
  }>;
  activeSession: string | null;
  terminals: Array<{ id: string; sessionId: string; title: string }>;
  activeTerminal?: Record<string, string | null>;
  openPaths?: Record<string, string[]>;
  activePath?: Record<string, string | null>;
  gridSlots?: (string | null)[];
};

/**
 * Translate a v2 workspace into v3, **preserving every id** so the live
 * `claude-<id>` / `term-<id>` sessions on the host reattach instead of
 * re-spawning. Dropping state (as the v1→v2 bump did) would orphan running work.
 *
 * - each distinct `target` → a Server (first occurrence sets the target);
 * - each `(target, folder)` → a Project (two sessions in one folder share it);
 * - each old fused Session → a **Claude** session, id kept;
 * - each old `TerminalTab` → a **Terminal** session under its parent's Project,
 *   id kept; an orphan terminal (parent session gone) is dropped, because there
 *   is no Project to place it under and its reattach target is unknowable;
 * - `openPaths`/`activePath` re-key from session to project (files are
 *   per-project now), merging the paths of sessions that share a project;
 * - `gridSlots` (cell→sessionId) → session panes.
 *
 * Insertion order follows first appearance in `v2.sessions`, so the rail's
 * server/project order survives the upgrade.
 */
export function migrateV2toV3(v2: PersistedV2): PersistedV3 {
  const servers = new Map<ServerId, Server>();
  const projects = new Map<ProjectId, Project>();
  const sessions: SessionV3[] = [];
  /** old session id → its project, so terminals and open files can be placed. */
  const projectOfSession = new Map<string, ProjectId>();

  const ensureServer = (target: TargetRef): ServerId => {
    const id = serverId(target);
    if (!servers.has(id)) servers.set(id, { id, target });
    return id;
  };
  const ensureProject = (server: ServerId, folder: string): ProjectId => {
    const id = projectId(server, folder);
    if (!projects.has(id)) {
      projects.set(id, { id, serverId: server, folder, label: basename(folder) });
    }
    return id;
  };

  for (const s of v2.sessions) {
    const server = ensureServer(s.target);
    const project = ensureProject(server, s.folder);
    projectOfSession.set(s.id, project);
    sessions.push({
      id: s.id,
      projectId: project,
      kind: "claude",
      name: s.name,
      renamed: s.renamed,
      resume: s.resume,
      fullscreen: s.fullscreen,
      skipPermissions: s.skipPermissions,
      modelProfile: s.modelProfile,
      claudeAccount: s.claudeAccount,
      contextWindow: s.contextWindow,
    });
  }

  for (const t of v2.terminals ?? []) {
    const project = projectOfSession.get(t.sessionId);
    if (!project) continue; // orphan — no Project to place it under
    sessions.push({ id: t.id, projectId: project, kind: "terminal", name: t.title });
  }

  const openPaths: Record<ProjectId, string[]> = {};
  for (const [oldId, paths] of Object.entries(v2.openPaths ?? {})) {
    const project = projectOfSession.get(oldId);
    if (!project) continue;
    const merged = (openPaths[project] ??= []);
    for (const p of paths) if (!merged.includes(p)) merged.push(p);
  }

  const activePath: Record<ProjectId, string | null> = {};
  for (const [oldId, p] of Object.entries(v2.activePath ?? {})) {
    const project = projectOfSession.get(oldId);
    if (!project || !p) continue;
    activePath[project] ??= p; // first non-null wins when sessions merge
  }

  const panes: (PaneRef | null)[] = (v2.gridSlots ?? []).map((slot) =>
    slot ? { kind: "session", id: slot } : null,
  );

  return {
    version: 3,
    servers: [...servers.values()],
    projects: [...projects.values()],
    sessions,
    panes,
    activeSession: v2.activeSession ?? null,
    openPaths,
    activePath,
  };
}

// ── loading (v3, else migrate v2, else empty) ────────────────────────────────

export const EMPTY_V3: PersistedV3 = {
  version: 3,
  servers: [],
  projects: [],
  sessions: [],
  panes: [],
  activeSession: null,
  openPaths: {},
  activePath: {},
};

/**
 * Resolve the persisted workspace from the two possible localStorage blobs,
 * given their raw strings (the caller does the `localStorage.getItem`, so this
 * stays pure and testable).
 *
 * - a v3 blob wins, spread over `EMPTY_V3` so a blob from an older v3 build that
 *   lacks a key added since is not a blank app (the v2 store used this same
 *   defensive spread);
 * - otherwise a v2 blob is **migrated** (never dropped — see `migrateV2toV3`);
 * - otherwise, or on any parse error, a fresh empty workspace.
 */
export function resolveWorkspace(v3raw: string | null, v2raw: string | null): PersistedV3 {
  if (v3raw) {
    try {
      return { ...EMPTY_V3, ...(JSON.parse(v3raw) as Partial<PersistedV3>), version: 3 };
    } catch {
      // fall through — a corrupt v3 blob must not wedge the app
    }
  }
  if (v2raw) {
    try {
      return migrateV2toV3(JSON.parse(v2raw) as PersistedV2);
    } catch {
      // fall through
    }
  }
  return EMPTY_V3;
}

// ── creation (deterministic ids, so re-adding an existing node dedups) ───────

/** A Server for a target — id derived, so two calls for one target are one Server. */
export function makeServer(target: TargetRef): Server {
  return { id: serverId(target), target };
}

/** A Project on a Server — id derived from `(server, folder)`, so re-adding the
 *  same folder returns an equal id and dedups rather than double-creating. */
export function makeProject(server: ServerId, folder: string, label?: string): Project {
  return { id: projectId(server, folder), serverId: server, folder, label: label ?? basename(folder) };
}
