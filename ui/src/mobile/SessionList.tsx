import { useRef } from "react";

import type { ServerGroup, Row } from "../lib/mobile-sessions";
import { totalNeedsYou } from "../lib/mobile-sessions";
import { ChevronIcon, MoreIcon, PlusIcon, TerminalIcon } from "./icons";
import { SHORT_STATE, STATE_LABEL, StateDot } from "./StateDot";
import { PanelLoader } from "../components/PanelLoader";
import type { Reach } from "./live";

const KIND: Record<string, string> = { claude: "Claude", pi: "pi", codex: "Codex", terminal: "terminal" };

/** How long a press must last to open a row's actions instead of the row. */
const LONG_PRESS_MS = 500;

function SessionRow({
  row,
  selected,
  onOpen,
  onActions,
}: {
  row: Row;
  selected: boolean;
  onOpen: (id: string) => void;
  onActions: (id: string) => void;
}) {
  // A long press opens the actions; the release that ends it must not also open the row.
  const timer = useRef<number | undefined>(undefined);
  const fired = useRef(false);
  const cancel = () => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = undefined;
  };
  return (
    <li className="m-row-wrap">
      <button
        type="button"
        className="m-row"
        aria-current={selected ? "page" : undefined}
        onClick={() => {
          if (fired.current) {
            fired.current = false;
            return;
          }
          onOpen(row.id);
        }}
        onPointerDown={(e) => {
          if (e.pointerType === "mouse") return;
          fired.current = false;
          cancel();
          timer.current = window.setTimeout(() => {
            fired.current = true;
            onActions(row.id);
          }, LONG_PRESS_MS);
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onContextMenu={(e) => {
          e.preventDefault();
          cancel();
          onActions(row.id);
        }}
        title={row.state ? STATE_LABEL[row.state] : undefined}
        // A row is two lines on purpose — the name, then kind and state.
        data-renderlint-ignore="button-text-wrap"
        data-renderlint-reason="A session row is deliberately two lines: its name, then its kind and state."
      >
        <span className="m-row-mark">
          {row.state ? <StateDot state={row.state} /> : <TerminalIcon size={16} />}
        </span>
        <span className="m-row-text">
          <span className="m-row-name">{row.name}</span>
          <span className="m-row-sub">
            {KIND[row.kind] ?? row.kind}
            {row.hibernated ? " · hibernated — opens awake" : row.state ? ` · ${SHORT_STATE[row.state]}` : ""}
          </span>
        </span>
        <ChevronIcon />
      </button>
      <button type="button" className="m-icon-btn m-row-more" onClick={() => onActions(row.id)} aria-label={`Actions for ${row.name}`}>
        <MoreIcon size={20} />
      </button>
    </li>
  );
}

function ServerHead({
  id,
  label,
  state,
  needsYou,
  reach,
  empty,
  onOpenServer,
}: {
  id: string;
  label: string;
  state?: ServerGroup["state"];
  needsYou?: number;
  reach?: Reach;
  empty?: boolean;
  onOpenServer: (id: string) => void;
}) {
  const down = reach && !reach.ok && id !== "local";
  return (
    <h2 className="m-server-head">
      <button
        type="button"
        className="m-server-btn"
        onClick={() => onOpenServer(id)}
        aria-label={`${label} — open its overview${down ? " (not reachable from the web host)" : ""}`}
        data-renderlint-ignore="button-text-wrap"
        data-renderlint-reason="A server header is its name and, when it matters, why it cannot be reached."
      >
        {state && <StateDot state={state} />}
        <span className="m-server-text">
          <span className="m-server-name">{label}</span>
          {down ? (
            <span className="m-server-note m-error">not reachable from the web host</span>
          ) : empty ? (
            <span className="m-server-note">nothing running</span>
          ) : null}
        </span>
        {!!needsYou && <span className="m-badge">{needsYou}</span>}
        <ChevronIcon size={16} />
      </button>
    </h2>
  );
}

/**
 * Every session the hosts are running (`live.ts`), by server then project, agents
 * first and terminals as a quieter group beneath them. The list itself is the
 * scrolling element and carries its own ceiling — a host holds more sessions
 * than the one you develop against.
 *
 * `+` starts a session; `⋯` (or a long press) on a row offers its verbs; a
 * server's header opens that server's overview and performance.
 */
export function SessionList({
  groups,
  emptyServers = [],
  selectedId,
  onOpen,
  onActions,
  onOpenServer,
  onNewSession,
  onMenu,
  reach = {},
  loading = false,
  error = null,
}: {
  groups: ServerGroup[];
  /** Servers in the workspace with nothing to list — still reachable from here. */
  emptyServers?: { id: string; label: string }[];
  selectedId: string | null;
  onOpen: (id: string) => void;
  onActions: (id: string) => void;
  onOpenServer: (id: string) => void;
  onNewSession: () => void;
  onMenu: () => void;
  reach?: Record<string, Reach>;
  /** The first read of the hosts' sessions has not answered yet (held ≤2s). */
  loading?: boolean;
  /** The last read of this host failed. Rows already listed stay. */
  error?: string | null;
}) {
  const waiting = totalNeedsYou(groups);
  return (
    <div className="m-list-screen">
      <header className="m-top">
        <h1 className="m-brand">rmux</h1>
        <span className="m-top-note" role="status">
          {waiting ? `${waiting} ${waiting === 1 ? "needs" : "need"} you` : groups.length ? "nothing waiting" : ""}
        </span>
        <button type="button" className="m-icon-btn" onClick={onNewSession} aria-label="New session" title="New session">
          <PlusIcon />
        </button>
        <button type="button" className="m-icon-btn" onClick={onMenu} aria-label="More: add a server, sync" title="More">
          <MoreIcon />
        </button>
      </header>
      <nav className="m-list" aria-label="Sessions">
        {error && (
          <p className="m-list-note" role="status">
            Couldn't refresh the list: {error}. Showing what was last known.
          </p>
        )}
        {loading ? (
          <PanelLoader variant="rows" phase="Reading the host's sessions" />
        ) : groups.length === 0 && emptyServers.length === 0 ? (
          <div className="m-empty">
            <p className="m-empty-title">{error ? "Couldn't reach the host" : "Nothing running on this host"}</p>
            <p className="m-empty-body">
              {error
                ? "The list fills in once the host answers. It is retried every few seconds."
                : "Start one with + above. Sessions started on the host or from the desktop app appear here within a few seconds."}
            </p>
          </div>
        ) : (
          <>
            {groups.map((g) => (
              <section key={g.id} className="m-server" aria-label={g.label}>
                <ServerHead id={g.id} label={g.label} state={g.state} needsYou={g.needsYou} reach={reach[g.id]} onOpenServer={onOpenServer} />
                {g.projects.map((p) => (
                  <div key={p.id} className="m-project">
                    <h3 className="m-project-head" title={p.folder}>
                      <span className="m-project-name">{p.label}</span>
                      <span className="m-project-folder">{p.folder}</span>
                    </h3>
                    {p.agents.length > 0 && (
                      <ul className="m-rows">
                        {p.agents.map((r) => (
                          <SessionRow key={r.id} row={r} selected={r.id === selectedId} onOpen={onOpen} onActions={onActions} />
                        ))}
                      </ul>
                    )}
                    {p.terminals.length > 0 && (
                      <>
                        <h4 className="m-sub-head">Terminals</h4>
                        <ul className="m-rows m-rows-quiet">
                          {p.terminals.map((r) => (
                            <SessionRow key={r.id} row={r} selected={r.id === selectedId} onOpen={onOpen} onActions={onActions} />
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                ))}
              </section>
            ))}
            {emptyServers.map((s) => (
              <section key={s.id} className="m-server" aria-label={s.label}>
                <ServerHead id={s.id} label={s.label} reach={reach[s.id]} empty onOpenServer={onOpenServer} />
              </section>
            ))}
          </>
        )}
      </nav>
    </div>
  );
}
