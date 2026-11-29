import { useState } from "react";

import { useWorkspace } from "../lib/workspace";
import type { SessionV3 } from "../lib/workspace-model";
import { MenuItem, MenuSurface, type MenuAt } from "./Menu";
import { Icon, IconButton } from "./SessionPaneChrome";

/** A power symbol — restart or put to sleep. */
export const POWER_PATH = "M12 3v8M7.05 6.05a7 7 0 109.9 0";

/** The agents that can restart and hibernate: their conversation resumes. */
export function canHibernate(kind: SessionV3["kind"]): boolean {
  return kind === "claude" || kind === "codex" || kind === "pi";
}

/**
 * RESTART and HIBERNATE, in an agent pane's header.
 *
 * **Restart is not RELOAD.** RELOAD reattaches to the process that is already
 * running and changes nothing. Restart *ends* the process and starts it again
 * under the same name, resumed on the same conversation, with this pane's
 * current settings — permissions, rendering, model profile (re-sent, so a key
 * just edited applies) and role — on the newest rmux agent on the host. It is
 * how a changed profile, or a fix in a new rmux, reaches a running session.
 *
 * **Hibernate** ends the process to give its memory back and keeps the
 * conversation; opening the session again wakes it.
 *
 * Both interrupt a turn in progress, so they sit behind a menu rather than on
 * one click, and each says what it does before it is chosen. The outcome is
 * reported beside the button (the inline-outcome rule): in flight, then the
 * error if there is one.
 */
export function SessionPowerButton({ session }: { session: SessionV3 }) {
  const restartSession = useWorkspace((s) => s.restartSession);
  const hibernateSession = useWorkspace((s) => s.hibernateSession);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [busy, setBusy] = useState<"restart" | "hibernate" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!canHibernate(session.kind)) return null;

  const run = async (what: "restart" | "hibernate") => {
    setMenu(null);
    setBusy(what);
    setError(null);
    const failed = what === "restart" ? await restartSession(session.id) : await hibernateSession(session.id);
    setBusy(null);
    if (failed) setError(failed);
  };

  return (
    <>
      {busy && (
        <span className="micro shrink-0" style={{ color: "var(--text-soft)" }}>
          {busy === "restart" ? "RESTARTING…" : "HIBERNATING…"}
        </span>
      )}
      {error && (
        <button
          type="button"
          className="micro max-w-[240px] shrink truncate"
          style={{ color: "rgb(var(--primary))" }}
          title={error}
          onClick={() => setError(null)}
        >
          {error}
        </button>
      )}
      <IconButton
        label="Restart or hibernate this session"
        disabled={busy !== null}
        onClick={() => {
          // Anchored under the button; the menu flips and clamps itself.
          const el = document.activeElement as HTMLElement | null;
          const r = el?.getBoundingClientRect();
          setMenu(r ? { x: r.left, y: r.bottom + 4 } : { x: 200, y: 80 });
        }}
      >
        <Icon d={POWER_PATH} />
      </IconButton>
      {menu && (
        <MenuSurface at={menu} onClose={() => setMenu(null)} minWidth={300}>
          <MenuItem
            label="Restart session"
            hint="same conversation"
            onClick={() => void run("restart")}
          />
          <p className="micro px-3 pb-2" style={{ color: "var(--text-faint)" }}>
            Ends it and starts it again on this conversation, with this pane&apos;s permissions, profile and
            role — on the newest rmux. A turn in progress stops.
          </p>
          <MenuItem label="Hibernate" hint="frees its memory" onClick={() => void run("hibernate")} />
          <p className="micro px-3 pb-2" style={{ color: "var(--text-faint)" }}>
            Ends the process and keeps the conversation. Opening the session wakes it.
          </p>
        </MenuSurface>
      )}
    </>
  );
}

/**
 * What a hibernated session's pane shows instead of its terminal: nothing is
 * running, so there is nothing to attach to — and attaching *is* waking. One
 * click anywhere wakes it; it is not done on mount, because a hibernated pane
 * may simply be on screen in a grid or a warm tab, and waking everything the
 * operator happens to see would undo what hibernation was for.
 */
export function HibernatedPane({ session }: { session: SessionV3 }) {
  const wakeSession = useWorkspace((s) => s.wakeSession);
  return (
    <button
      type="button"
      className="grid h-full w-full place-items-center"
      style={{ background: "transparent" }}
      onClick={() => wakeSession(session.id)}
      title={`Wake ${session.name} — resumes the same conversation`}
    >
      <span className="flex flex-col items-center gap-2">
        <span className="kicker" style={{ color: "var(--text-soft)" }}>
          HIBERNATED
        </span>
        <span className="data text-[12px]" style={{ color: "var(--text)" }}>
          {session.name}
        </span>
        <span className="micro" style={{ color: "var(--text-faint)" }}>
          Its process was ended to free memory; the conversation is kept.
        </span>
        <span className="chip mt-1">WAKE</span>
      </span>
    </button>
  );
}

/** A RESTART or HIBERNATE in flight: the terminal is let go of until it is done. */
export function PausingPane({ what }: { what: "restart" | "hibernate" }) {
  return (
    <div className="grid h-full place-items-center">
      <span className="micro" style={{ color: "var(--text-soft)" }}>
        {what === "restart" ? "RESTARTING — resuming the same conversation…" : "HIBERNATING — ending the process, keeping the conversation…"}
      </span>
    </div>
  );
}
