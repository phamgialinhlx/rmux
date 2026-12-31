import { useEffect, useMemo, useState } from "react";

import { useWorkspace } from "../lib/workspace";
import { startStatusWatch } from "../lib/status-watch";
import { isMac } from "../lib/shortcuts";
import { type SwitchItem } from "../lib/quick-switch";
import { groupSessions, serverLabel } from "../lib/mobile-sessions";
import { QuickSwitch } from "./QuickSwitch";
import { liveFilter } from "../lib/mobile-live";
import { reattachName } from "../lib/workspace-model";
import { useLiveSessions } from "./live";
import { useVisualViewport } from "./viewport";
import { useRoute } from "./route";
import { SessionList } from "./SessionList";
import { ChatScreen } from "./ChatScreen";
import { ServerScreen } from "./ServerScreen";
import { NewSession } from "./NewSession";
import { SessionActions } from "./SessionActions";
import { AddServer, ListMenu, SyncInfo } from "./ListSheets";
import { BackIcon } from "./icons";

const SHOWN_KINDS = new Set(["claude", "pi", "codex", "terminal"]);

type SheetState =
  | { kind: "new"; server?: string | null }
  | { kind: "actions"; id: string }
  | { kind: "menu" }
  | { kind: "add" }
  | { kind: "info" }
  | null;

/**
 * rmux on a phone or a tablet: the session list, a conversation, a server.
 *
 * Phone (narrow): one screen at a time, list → chat (or server) with a back
 * button. Tablet (≥ 768px): both, side by side. The split is CSS
 * (`data-screen`), so a rotating iPad changes layout without remounting the
 * conversation. New session, a row's actions, add-a-server and the sync sheet
 * open over whichever screen is showing.
 */
export function MobileApp() {
  useVisualViewport();
  // The same status stream the desktop rail uses, started once for the app.
  useEffect(() => startStatusWatch(), []);

  const { route, open, openServer, setView, setTab, back } = useRoute();
  const servers = useWorkspace((s) => s.servers);
  const projects = useWorkspace((s) => s.projects);
  const sessions = useWorkspace((s) => s.sessions);
  const runtime = useWorkspace((s) => s.runtime);
  const seen = useWorkspace((s) => s.seen);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [switcher, setSwitcher] = useState(false);

  // ⌘K on macOS, Ctrl+K everywhere else (a web build opened in a laptop browser
  // is the case this exists for). `isMac()` reads the real platform, so Windows
  // and Linux get Ctrl without a second switch.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac() ? e.metaKey : e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setSwitcher((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const liveState = useLiveSessions();
  // Rows whose daemon ended are hidden — a view filter; nothing is closed.
  const shown = useMemo(() => {
    const serverOfProject = new Map(projects.map((p) => [p.id, p.serverId]));
    let rows = sessions.map((s) => ({ ...s, key: reattachName(s), serverId: serverOfProject.get(s.projectId) ?? "" }));
    for (const [serverId, live] of Object.entries(liveState.live)) rows = liveFilter(rows, serverId, live);
    return rows;
  }, [sessions, projects, liveState.live]);

  const groups = useMemo(
    () => groupSessions({ servers, projects, sessions: shown, runtime, seen }),
    [servers, projects, shown, runtime, seen],
  );
  const emptyServers = useMemo(() => {
    const listed = new Set(groups.map((g) => g.id));
    return servers.filter((s) => !listed.has(s.id)).map((s) => ({ id: s.id, label: serverLabel(s.target) }));
  }, [groups, servers]);

  // Every shown session, flattened for the ⌘K/Ctrl+K switcher — the same rows
  // the list draws, ranked by `quick-switch.ts`.
  const switchItems = useMemo<SwitchItem[]>(() => {
    const out: SwitchItem[] = [];
    for (const g of groups) {
      for (const p of g.projects) {
        for (const r of [...p.agents, ...p.terminals]) {
          out.push({
            kind: "session",
            id: r.id,
            name: r.name,
            sessionKind: r.kind,
            state: r.state,
            machine: g.label,
            project: p.label,
            lastStatusAt: r.lastStatusAt,
          });
        }
      }
    }
    return out;
  }, [groups]);

  const selected = route.session ? sessions.find((s) => s.id === route.session && SHOWN_KINDS.has(s.kind)) : undefined;
  const actionsFor = sheet?.kind === "actions" ? sessions.find((s) => s.id === sheet.id) : undefined;

  return (
    <div className="m-app" data-screen={route.session || route.server ? "chat" : "list"}>
      <aside className="m-pane-list">
        <SessionList
          groups={groups}
          emptyServers={emptyServers}
          selectedId={route.session}
          onOpen={open}
          onActions={(id) => setSheet({ kind: "actions", id })}
          onOpenServer={(id) => openServer(id)}
          onNewSession={() => setSheet({ kind: "new" })}
          onMenu={() => setSheet({ kind: "menu" })}
          reach={liveState.reach}
          loading={liveState.loading}
          error={liveState.error}
        />
      </aside>
      <main className="m-pane-chat">
        {selected ? (
          <ChatScreen
            key={selected.id}
            session={selected}
            view={route.view}
            onView={setView}
            onBack={back}
            onActions={() => setSheet({ kind: "actions", id: selected.id })}
          />
        ) : route.session ? (
          <div className="m-chat-screen">
            <header className="m-top">
              <button type="button" className="m-icon-btn m-back" onClick={back} aria-label="Back to sessions">
                <BackIcon />
              </button>
              <h1 className="m-title">Session not found</h1>
            </header>
            <div className="m-empty">
              <p className="m-empty-title">That session is not in this browser's workspace</p>
              <p className="m-empty-body">It may have been closed. Go back to the list to pick another.</p>
            </div>
          </div>
        ) : route.server ? (
          <ServerScreen
            key={route.server}
            serverId={route.server}
            tab={route.tab}
            reach={liveState.reach[route.server]}
            onTab={setTab}
            onBack={back}
            onOpen={open}
            onNewSession={(id) => setSheet({ kind: "new", server: id })}
            onRetry={liveState.retry}
          />
        ) : (
          <div className="m-empty m-empty-center">
            <p className="m-empty-title">Pick a session</p>
            <p className="m-empty-body">Its conversation opens here. Tap a server's name for its overview.</p>
          </div>
        )}
      </main>

      {sheet?.kind === "new" && (
        <NewSession
          reach={liveState.reach}
          initialServer={sheet.server}
          onClose={() => setSheet(null)}
          onCreated={(id) => {
            setSheet(null);
            open(id);
            liveState.refresh();
          }}
        />
      )}
      {sheet?.kind === "actions" && actionsFor && (
        <SessionActions
          key={actionsFor.id}
          session={actionsFor}
          onClose={() => setSheet(null)}
          onRemoved={() => {
            setSheet(null);
            if (route.session === actionsFor.id) back();
          }}
        />
      )}
      {sheet?.kind === "menu" && (
        <ListMenu onClose={() => setSheet(null)} onAddServer={() => setSheet({ kind: "add" })} onInfo={() => setSheet({ kind: "info" })} />
      )}
      {sheet?.kind === "add" && <AddServer onClose={() => setSheet(null)} onAdded={liveState.refresh} />}
      {sheet?.kind === "info" && (
        <SyncInfo
          sync={liveState.sync}
          reach={liveState.reach}
          onClose={() => setSheet(null)}
          onRetry={liveState.retry}
          onOpenServer={(id) => {
            setSheet(null);
            openServer(id);
          }}
        />
      )}
      {switcher && (
        <QuickSwitch items={switchItems} onPick={(id) => open(id)} onClose={() => setSwitcher(false)} />
      )}
    </div>
  );
}
