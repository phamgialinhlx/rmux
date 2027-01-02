import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
  CloseIcon,
  FOLD_KEY,
  HostIcon,
  PlusIcon,
  ProfileLine,
  RAIL_DEFAULT,
  StateMark,
  TerminalMark,
  TileMark,
  serverLabel,
  useSidebarModel,
  useToggleSet,
  type MachineModel,
  type SidebarProps,
  type SpaceModel,
} from "../components/WorkspaceRail";
import { MenuDivider, MenuItem, MenuSurface, type MenuAt } from "../components/Menu";
import { RailGrip } from "../components/RailGrip";
import { RunningSessions } from "../components/RunningSessions";
import { ServerConnectionSettings } from "../components/ServerConnectionSettings";
import { canHibernate } from "../components/SessionPower";
import { PROJECT_DRAG_EVENT, PROJECT_DRAG_TYPE } from "../components/WorkspaceDeck";
import { api, type GitBranch } from "../lib/api";
import { isAgentKind, needsYou, type AgentState } from "../lib/agent-state";
import { isServerConnected, markDisconnected, useBranches, useBranchPoll } from "../lib/git-branch";
import { leaves, sessionsInTab, tabLabel, tabsOf, tileOf, type Tab } from "../lib/layout-tree";
import { useRailWidth } from "../lib/rail-width";
import { beginSessionDrag, endSessionDrag } from "../lib/session-drag";
import { isMac } from "../lib/shortcuts";
import { useWorkspace } from "../lib/workspace";
import type { SessionV3 } from "../lib/workspace-model";
import { NewSessionDialog, type NewKind } from "./NewSession";

/**
 * The new UI's sidebar: **one list, and every session in it once.**
 *
 * Machine → project → session. The tabs, the panes inside them and a separate
 * agents list used to name the same session three times; here a tab is only
 * visible when it holds several panes, as a line joining their rows.
 *
 * **One rule for controls, on every row:** `+` adds the thing one level down (a
 * server, a project, a session) and `⋯` holds everything else — the same menu a
 * right-click opens. They appear on hover *in place of* the row's trailing text,
 * so they never cover the name.
 *
 * "N need you" narrows the list to what is waiting. Nothing is ever re-sorted:
 * a row that moves as its state changes moves under the operator's pointer.
 */

/** Projects are open until folded: a session hidden by default is one nobody sees finish. */
const CLOSED_KEY = "rmux.next.sidebar.closed";

type Model = ReturnType<typeof useSidebarModel>;

// ── pieces every row shares ──────────────────────────────────────────────────

function MoreIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3 10h4v4H3zM10 10h4v4h-4zM17 10h4v4h-4z" />
    </svg>
  );
}

function Chevron({ open, label, onClick }: { open: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="nx-chevron"
      aria-expanded={open}
      aria-label={`${open ? "Fold" : "Unfold"} ${label}`}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <svg width="8" height="8" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d={open ? "M1.5 3l3.5 4 3.5-4" : "M3 1.5l4 3.5-4 3.5"} />
      </svg>
    </button>
  );
}

const below = (e: MouseEvent): MenuAt => {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: r.left, y: r.bottom + 2 };
};

function RowActions({
  name,
  onAdd,
  addTitle,
  onMore,
}: {
  name: string;
  onAdd?: (at: MenuAt) => void;
  addTitle?: string;
  onMore: (at: MenuAt) => void;
}) {
  return (
    <span className="nx-actions" onClick={(e) => e.stopPropagation()}>
      {onAdd && (
        <button type="button" className="nx-act" aria-label={addTitle} title={addTitle} onClick={(e) => onAdd(below(e))}>
          <PlusIcon />
        </button>
      )}
      <button type="button" className="nx-act" aria-label={`More actions for ${name}`} title="More actions" onClick={(e) => onMore(below(e))}>
        <MoreIcon />
      </button>
    </span>
  );
}

function RenameInput({ value, label, onDone }: { value: string; label: string; onDone: (next: string | null) => void }) {
  const cancelled = useRef(false);
  return (
    <input
      autoFocus
      defaultValue={value}
      aria-label={label}
      spellCheck={false}
      className="nx-rename"
      onClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => {
        const next = e.currentTarget.value.trim();
        onDone(!cancelled.current && next && next !== value ? next : null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") cancelled.current = true;
        if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
      }}
    />
  );
}

/** Ending work on a host is always asked, and the question names what ends. */
function Confirm({ text, verb, onYes, onNo }: { text: string; verb: string; onYes: () => void; onNo: () => void }) {
  return (
    <div className="nx-confirm">
      <span>{text}</span>
      <button type="button" className="chip" style={{ color: "var(--st-blocked)" }} onClick={onYes}>
        {verb}
      </button>
      <button type="button" className="chip" onClick={onNo}>
        cancel
      </button>
    </div>
  );
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// ── a session ────────────────────────────────────────────────────────────────

const KIND_NAME: Record<string, string> = {
  claude: "Claude session",
  pi: "pi session",
  codex: "Codex session",
  dsh: "DeepSeek Harness",
  terminal: "shell",
};

function SessionRow({
  session,
  state,
  active,
  onScreen,
  parentName,
  where,
}: {
  session: SessionV3;
  state: AgentState | null;
  active: boolean;
  onScreen: boolean;
  parentName?: string;
  /** The tab it is in, for the tooltip. */
  where?: string;
}) {
  const activate = useWorkspace((s) => s.activate);
  const rename = useWorkspace((s) => s.renameSession);
  const detach = useWorkspace((s) => s.detachSession);
  const remove = useWorkspace((s) => s.removeSession);
  const restart = useWorkspace((s) => s.restartSession);
  const hibernate = useWorkspace((s) => s.hibernateSession);
  const error = useWorkspace((s) => s.runtime[session.id]?.error ?? null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // A restart or hibernate the host refused, kept on the row until dismissed.
  const [refused, setRefused] = useState<string | null>(null);

  const pick = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };
  const power = (run: () => Promise<string | null>) =>
    pick(() => {
      setRefused(null);
      void run().then(setRefused);
    });
  const kind = KIND_NAME[session.kind] ?? session.kind;

  return (
    <div data-session={session.id}>
      <div
        className="nx-row nx-session"
        data-active={active}
        data-on-screen={onScreen}
        data-open={!!menu}
        data-dim={!!session.hidden || !!session.hibernated}
        draggable={!editing}
        onDragStart={(e) => beginSessionDrag(e.dataTransfer, { kind: "session", sessionId: session.id })}
        onDragEnd={() => endSessionDrag()}
        onClick={() => !editing && activate(session.id)}
        onDoubleClick={() => setEditing(true)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        title={[
          session.name,
          [kind, where].filter(Boolean).join(" · "),
          parentName && `Spawned by ${parentName}`,
          session.hidden && "Hidden — still running; click to show it",
          session.hibernated && "Hibernated to free memory — click to wake it",
        ]
          .filter(Boolean)
          .join("\n")}
      >
        {isAgentKind(session.kind) ? (
          <StateMark state={state} />
        ) : (
          <span className="nx-term">
            <TerminalMark color="currentColor" />
          </span>
        )}
        {editing ? (
          <RenameInput
            value={session.name}
            label="Session name"
            onDone={(next) => {
              if (next) rename(session.id, next);
              setEditing(false);
            }}
          />
        ) : (
          <>
            <button type="button" className="nx-name">
              {parentName && <span aria-label={`spawned by ${parentName}`}>↳ </span>}
              {session.name}
            </button>
            {(session.hibernated || (session.kind !== "claude" && session.kind !== "terminal")) && (
              <span className="nx-meta">{session.hibernated ? "asleep" : session.kind}</span>
            )}
            <RowActions name={session.name} onMore={setMenu} />
          </>
        )}
      </div>

      {menu && (
        <MenuSurface at={menu} onClose={() => setMenu(null)} minWidth={210}>
          <MenuItem label="Rename" hint="double-click" onClick={pick(() => setEditing(true))} />
          {canHibernate(session.kind) &&
            (session.hibernated ? (
              <MenuItem label="Wake" hint="same conversation" onClick={pick(() => activate(session.id))} />
            ) : (
              <>
                <MenuItem label="Restart session" hint="same conversation" onClick={power(() => restart(session.id))} />
                {(session.kind === "claude" || session.kind === "codex") && !session.skipPermissions && (
                  <MenuItem
                    label="Restart in dangerous mode"
                    hint="skips permission checks"
                    destructive
                    onClick={power(() => restart(session.id, { dangerous: true }))}
                  />
                )}
                <MenuItem label="Hibernate" hint="frees its memory" onClick={power(() => hibernate(session.id))} />
              </>
            ))}
          <MenuDivider />
          <MenuItem label="Detach" hint="keeps running" onClick={pick(() => detach(session.id))} />
          <MenuItem label="Close session…" destructive onClick={pick(() => setConfirming(true))} />
        </MenuSurface>
      )}

      {/* Which account a fallback chain is on now: a provider change must be seen. */}
      <div className="nx-sub">
        <ProfileLine session={session} />
      </div>
      {error && <p className="nx-sub nx-error">{error}</p>}
      {refused && (
        <button type="button" className="nx-sub nx-error" title="Dismiss" onClick={() => setRefused(null)}>
          {refused}
        </button>
      )}
      {confirming && (
        <Confirm
          text={`Ends this ${kind} on the server.`}
          verb="close it"
          onYes={() => remove(session.id)}
          onNo={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

// ── a project ────────────────────────────────────────────────────────────────

function BranchText({ branch }: { branch: GitBranch }) {
  return (
    <>
      <span className="nx-branch">{branch.branch}</span>
      {branch.upstream && branch.ahead > 0 && <span className="nx-ahead">↑{branch.ahead}</span>}
      {branch.upstream && branch.behind > 0 && <span className="nx-behind">↓{branch.behind}</span>}
    </>
  );
}

function ProjectGroup({
  space,
  where,
  model,
  open,
  keep,
  onToggle,
  branch,
}: {
  space: SpaceModel;
  where: string;
  model: Model;
  open: boolean;
  /** The sessions to show; null shows all. */
  keep: Set<string> | null;
  onToggle: () => void;
  branch: GitBranch | null | undefined;
}) {
  const { project } = space;
  const sessions = useWorkspace((s) => s.sessions);
  const activeSession = useWorkspace((s) => s.activeSession);
  const selectProject = useWorkspace((s) => s.selectProject);
  const openBeside = useWorkspace((s) => s.openBeside);
  const closeTile = useWorkspace((s) => s.closeTile);
  const openFiles = useWorkspace((s) => s.openFiles);
  const openSession = useWorkspace((s) => s.openSession);
  const addSession = useWorkspace((s) => s.addSession);
  const removeProject = useWorkspace((s) => s.removeProject);
  const renameProject = useWorkspace((s) => s.renameProject);
  const focusLeaf = useWorkspace((s) => s.focusLeaf);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [adding, setAdding] = useState<MenuAt | null>(null);
  const [dialog, setDialog] = useState<NewKind | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const mine = useMemo(() => sessions.filter((s) => s.projectId === project.id), [sessions, project.id]);
  const nameOf = (id: string) => sessions.find((s) => s.id === id)?.name;
  const selected = model.layout.activeProject === project.id;
  const tileNo = model.tiles.get(project.id);
  const tileId = tileNo ? tileOf(model.layout, project.id)?.id : undefined;
  const { tabs } = tabsOf(model.layout, project.id);
  const located = new Set(tabs.flatMap(sessionsInTab));
  const loose = mine.filter((s) => !located.has(s.id));
  const foldable = tabs.length > 0 || loose.length > 0;

  const row = (session: SessionV3, where?: string) =>
    keep && !keep.has(session.id) ? null : (
      <SessionRow
        key={session.id}
        session={session}
        state={model.stateOf[session.id] ?? null}
        active={session.id === activeSession}
        onScreen={model.onScreen.has(session.id)}
        parentName={session.parentId ? nameOf(session.parentId) : undefined}
        where={where}
      />
    );

  const tabRows = (tab: Tab, index: number) => {
    const title = `Tab ${index + 1}${tab.renamed ? `: ${tabLabel(tab, index, nameOf)}` : ""}`;
    const rows = leaves(tab.root)
      .map((leaf): ReactNode => {
        const { pane } = leaf;
        if (pane.kind === "session") {
          const session = mine.find((s) => s.id === pane.id);
          return session ? row(session, title) : null;
        }
        if (keep) return null;
        return (
          <div key={leaf.id} className="nx-row nx-session" title={title} onClick={() => focusLeaf(project.id, tab.id, leaf.id)}>
            <span className="sb-state" aria-hidden="true" />
            <button type="button" className="nx-name">
              {pane.kind === "host" ? "Host" : "Files"}
            </button>
          </div>
        );
      })
      .filter(Boolean);
    if (rows.length === 0) return null;
    return (
      <div key={tab.id} className={rows.length > 1 ? "nx-split" : undefined}>
        {rows}
      </div>
    );
  };

  const pick = (fn: () => void) => () => {
    setMenu(null);
    setAdding(null);
    fn();
  };

  return (
    <div>
      <div
        className="nx-row nx-project"
        data-active={selected}
        data-open={!!menu || !!adding}
        // ⌘-click (Ctrl-click off macOS) opens the project in a tile beside the focused one.
        onClick={(e) => ((isMac() ? e.metaKey : e.ctrlKey) ? openBeside(project.id) : selectProject(project.id))}
        draggable={!editing}
        onDragStart={(e) => {
          e.dataTransfer.setData(PROJECT_DRAG_TYPE, project.id);
          e.dataTransfer.effectAllowed = "move";
          window.dispatchEvent(new CustomEvent(PROJECT_DRAG_EVENT, { detail: true }));
        }}
        onDragEnd={() => window.dispatchEvent(new CustomEvent(PROJECT_DRAG_EVENT, { detail: false }))}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        title={[
          project.running ? "Sessions adopted from this host" : `${project.folder} on ${where}`,
          branch && `${branch.branch}${branch.upstream ? ` → ${branch.upstream}` : " (no upstream)"}`,
        ]
          .filter(Boolean)
          .join("\n")}
      >
        {foldable ? <Chevron open={open} label={project.label} onClick={onToggle} /> : <span className="nx-chevron" />}
        {/* Folded, the project speaks for the sessions it hides; open, they speak for themselves. */}
        {!open && space.state && <StateMark state={space.state} />}
        {tileNo && <TileMark n={tileNo} focused={selected} />}
        {editing ? (
          <RenameInput
            value={project.label}
            label="Project name"
            onDone={(next) => {
              if (next) renameProject(project.id, next);
              setEditing(false);
            }}
          />
        ) : (
          <>
            <button type="button" className="nx-name">
              {project.label}
            </button>
            {branch && (
              <span className="nx-meta">
                <BranchText branch={branch} />
              </span>
            )}
            <RowActions name={project.label} addTitle={`New session in ${project.label}`} onAdd={setAdding} onMore={setMenu} />
          </>
        )}
      </div>

      {adding && (
        <MenuSurface at={adding} onClose={() => setAdding(null)} minWidth={180}>
          <MenuItem label="Terminal" onClick={pick(() => openSession(addSession(project.id, "terminal")))} />
          <MenuItem label="Claude…" onClick={pick(() => setDialog("claude"))} />
          <MenuItem label="Codex…" onClick={pick(() => setDialog("codex"))} />
          <MenuItem label="pi…" onClick={pick(() => setDialog("pi"))} />
          <MenuItem label="DeepSeek Harness" onClick={pick(() => openSession(addSession(project.id, "dsh")))} />
        </MenuSurface>
      )}
      {menu && (
        <MenuSurface at={menu} onClose={() => setMenu(null)} minWidth={210}>
          <MenuItem label="Open files" onClick={pick(() => openFiles(project.id))} />
          {!tileNo && !selected && (
            <MenuItem label="Open beside" hint={isMac() ? "⌘-click" : "Ctrl-click"} onClick={pick(() => openBeside(project.id))} />
          )}
          {tileId && <MenuItem label="Close its tile" hint="keeps running" onClick={pick(() => closeTile(tileId))} />}
          <MenuItem label="Rename" onClick={pick(() => setEditing(true))} />
          <MenuDivider />
          <MenuItem label="Remove project…" destructive onClick={pick(() => setConfirming(true))} />
        </MenuSurface>
      )}
      {dialog && <NewSessionDialog kind={dialog} project={project} where={where} onClose={() => setDialog(null)} />}
      {confirming && (
        <Confirm
          text={mine.length > 0 ? `Ends ${count(mine.length, "session")} on the server.` : "Removes this project from the list."}
          verb="remove it"
          onYes={() => {
            setConfirming(false);
            removeProject(project.id);
          }}
          onNo={() => setConfirming(false)}
        />
      )}

      {open && (
        <>
          {tabs.map(tabRows)}
          {loose.map((s) => row(s))}
        </>
      )}
    </div>
  );
}

// ── a machine ────────────────────────────────────────────────────────────────

function MachineRow({
  machine,
  open,
  onToggle,
  onNewProject,
}: {
  machine: MachineModel;
  open: boolean;
  onToggle: () => void;
  onNewProject: (serverId: string) => void;
}) {
  const { server, state } = machine;
  const projects = useWorkspace((s) => s.projects);
  const sessions = useWorkspace((s) => s.sessions);
  // Subscribed so the connection label follows handles coming and going.
  useWorkspace((s) => s.live);
  const openHost = useWorkspace((s) => s.openHost);
  const removeServer = useWorkspace((s) => s.removeServer);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [settings, setSettings] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** What the last disconnect did, shown under the machine it was asked of. */
  const [note, setNote] = useState<string | null>(null);

  const label = serverLabel(server);
  const local = !server.target.host;
  const offline = !local && !isServerConnected(server.id);
  const mine = new Set(projects.filter((p) => p.serverId === server.id).map((p) => p.id));
  const running = sessions.filter((s) => mine.has(s.projectId)).length;

  const disconnect = async (): Promise<string> => {
    // Stop the branch poll first, or it dials the host straight back.
    markDisconnected(server.id);
    const r = await api.serverDisconnect(server.target);
    if (r.closed) return "Disconnected. Sessions are still running; it reconnects on next use.";
    return r.evicted > 0 ? "Forgotten. Nothing was open." : "It was not connected.";
  };
  const pick = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };

  return (
    <>
      <div
        className="nx-row nx-machine"
        data-open={!!menu}
        onClick={onToggle}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        title={offline ? `${label}\nNot connected — reconnects on next use` : label}
      >
        {/* The icon leads and the arrow follows the name, so a server never
            reads as one more project: those lead with their arrow. */}
        <span className="nx-server">
          <HostIcon />
        </span>
        {!open && state && <StateMark state={state} />}
        <button type="button" className="nx-name">
          {label}
        </button>
        <Chevron open={open} label={label} onClick={onToggle} />
        {offline && <span className="nx-meta">offline</span>}
        <RowActions name={label} addTitle={`New project on ${label}`} onAdd={() => onNewProject(server.id)} onMore={setMenu} />
      </div>

      {menu && (
        <MenuSurface at={menu} onClose={() => setMenu(null)} minWidth={230}>
          <MenuItem label="Host" hint="processes, ports" onClick={pick(() => openHost(server.id))} />
          <MenuItem label="Attach a running session…" onClick={pick(() => setAttaching(true))} />
          {!local && <MenuItem label="Connection settings…" onClick={pick(() => setSettings(true))} />}
          <MenuDivider />
          <MenuItem
            label="Disconnect"
            hint="stays in the list"
            onClick={pick(() => {
              setNote("Disconnecting…");
              disconnect().then(setNote, (e: unknown) => setNote(e instanceof Error ? e.message : String(e)));
            })}
          />
          <MenuItem label="Remove server…" destructive onClick={pick(() => setConfirming(true))} />
        </MenuSurface>
      )}
      {settings && <ServerConnectionSettings server={server} onClose={() => setSettings(false)} onReconnect={disconnect} />}
      {attaching && <RunningSessions serverId={server.id} target={server.target} label={label} onClose={() => setAttaching(false)} />}
      {note && (
        <button type="button" className="nx-sub" title="Dismiss" onClick={() => setNote(null)}>
          {note}
        </button>
      )}
      {confirming && (
        <Confirm
          text={
            running > 0
              ? `Ends ${count(running, "session")} in ${count(mine.size, "project")} on the server.`
              : "Removes this server from the list."
          }
          verb="remove it"
          onYes={() => {
            setConfirming(false);
            removeServer(server.id);
          }}
          onNo={() => setConfirming(false)}
        />
      )}
    </>
  );
}

// ── the sidebar ──────────────────────────────────────────────────────────────

export function Sidebar({ onConnectServer, onNewProject }: SidebarProps) {
  const active = useWorkspace((s) => s.activeSession);
  const { width, startResize } = useRailWidth("rmux.rail.width", RAIL_DEFAULT);
  // Neither filter is stored: one that survived a restart would look like lost sessions.
  const [query, setQuery] = useState("");
  const [onlyNeeding, setOnlyNeeding] = useState(false);
  const model = useSidebarModel(query);
  const branches = useBranches();
  const [folded, toggleFold] = useToggleSet(FOLD_KEY);
  const [closed, toggleClosed] = useToggleSet(CLOSED_KEY);
  const aside = useRef<HTMLElement>(null);
  /** A switch made by clicking here is already where the operator is looking. */
  const pressedAt = useRef(0);

  useBranchPoll(true);

  // Switched off once nothing is waiting, or it would hide the list again hours later.
  useEffect(() => {
    if (model.needing === 0) setOnlyNeeding(false);
  }, [model.needing]);

  // Follow the active session: a switch from ⌘K or a notification unfolds to its
  // row, scrolls to it and flashes it, so nobody has to hunt for where they are.
  useEffect(() => {
    if (!active) return;
    const st = useWorkspace.getState();
    const session = st.sessions.find((s) => s.id === active);
    const project = session && st.projects.find((p) => p.id === session.projectId);
    if (!project) return;
    if (folded.has(project.serverId)) toggleFold(project.serverId);
    if (closed.has(project.id)) toggleClosed(project.id);
    if (Date.now() - pressedAt.current < 800) return;
    // Two frames: the unfold has to render before the row has a box.
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        const row = aside.current?.querySelector<HTMLElement>(`[data-session="${CSS.escape(active)}"]`);
        if (!row) return;
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        row.classList.remove("nx-flash");
        void row.offsetWidth; // restarts the animation on a repeat switch
        row.classList.add("nx-flash");
      });
    });
    return () => cancelAnimationFrame(raf);
    // Only a change of session moves the sidebar; folding by hand must stick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const narrowed = model.searching || onlyNeeding;
  /** The sessions of a project the filters keep; null when nothing filters it. */
  const keepFor = (space: SpaceModel): Set<string> | null => {
    if (!onlyNeeding) return space.visible;
    const ids = model.agents
      .filter((a) => a.session.projectId === space.project.id)
      // The open one stays: looking at it clears its mark, and the row must not
      // vanish from under the click that did it.
      .filter((a) => needsYou(a.state) || a.session.id === active)
      .map((a) => a.session.id);
    return new Set(ids);
  };
  const machines = model.machines
    .map((machine) => ({
      machine,
      spaces: machine.spaces.map((space) => ({ space, keep: keepFor(space) })).filter(({ keep }) => !onlyNeeding || keep!.size > 0),
    }))
    .filter(({ spaces }) => !onlyNeeding || spaces.length > 0);

  return (
    <aside ref={aside} className="sb nx" style={{ width }} aria-label="Sidebar" onPointerDownCapture={() => (pressedAt.current = Date.now())}>
      <RailGrip side="right" onPointerDown={(e) => startResize(e, "left")} />

      <div className="nx-top">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            setQuery("");
            e.currentTarget.blur();
          }}
          placeholder="Filter"
          aria-label="Filter projects and sessions"
          spellCheck={false}
          className="nx-filter"
        />
        {query && (
          <button type="button" className="nx-act" onClick={() => setQuery("")} aria-label="Clear the filter" title="Clear (Esc)">
            <CloseIcon />
          </button>
        )}
        {model.needing > 0 && (
          <button
            type="button"
            className="nx-needs"
            aria-pressed={onlyNeeding}
            onClick={() => setOnlyNeeding((on) => !on)}
            title={onlyNeeding ? "Show everything again" : "Show only sessions that are blocked, or finished and not looked at yet"}
          >
            {model.needing} need{model.needing === 1 ? "s" : ""} you
          </button>
        )}
        <button type="button" className="nx-act" onClick={onConnectServer} aria-label="Connect a server" title={`Connect a server (${isMac() ? "⌘N" : "Ctrl+N"})`}>
          <PlusIcon />
        </button>
      </div>

      <div className="nx-list">
        {machines.map(({ machine, spaces }) => {
          const id = machine.server.id;
          const open = narrowed || !folded.has(id);
          return (
            <section key={id}>
              <MachineRow machine={machine} open={open} onToggle={() => toggleFold(id)} onNewProject={onNewProject} />
              {open &&
                spaces.map(({ space, keep }) => (
                  <ProjectGroup
                    key={space.project.id}
                    space={space}
                    where={serverLabel(machine.server)}
                    model={model}
                    open={narrowed || !closed.has(space.project.id)}
                    keep={keep}
                    onToggle={() => toggleClosed(space.project.id)}
                    branch={branches[space.project.id]?.value}
                  />
                ))}
              {open && !narrowed && spaces.length === 0 && <p className="nx-sub">No projects yet. Add one with +</p>}
            </section>
          );
        })}
        {machines.length === 0 && <p className="nx-sub">{narrowed ? "Nothing matches." : "No servers yet. Connect one with +"}</p>}
      </div>
    </aside>
  );
}
