import { useEffect, useState } from "react";

import { api } from "../lib/api";
import { useWorkspace } from "../lib/workspace";
import { reattachName, type SessionV3 } from "../lib/workspace-model";
import { serverLabel } from "../lib/mobile-sessions";
import { hiddenKey, setHidden } from "../lib/mobile-sync";
import { canHibernate } from "../components/SessionPower";
import { Sheet } from "./Sheet";

const KIND: Record<string, string> = { claude: "Claude", pi: "pi", codex: "Codex", terminal: "terminal", dsh: "DeepSeek Harness" };

type Busy = "rename" | "restart" | "hibernate" | "wake" | null;
type Outcome = { ok: boolean; text: string } | null;

/** What ending this session stops, in words — the confirmation must name it. */
function whatEnds(session: SessionV3): string {
  if (session.kind === "terminal") return "its shell and anything running in it";
  const agent = KIND[session.kind] ?? session.kind;
  return session.kind === "claude" || session.kind === "codex"
    ? `the ${agent} process and the shell beside it`
    : `the ${agent} process`;
}

/**
 * Everything the desktop rail's right-click and a pane's power button offer for
 * one session, as a sheet of verbs — the same store actions, so a phone and a
 * desktop do exactly the same thing:
 *
 * - **Rename** — `renameSession` (local first; a terminal's alias also goes to the host).
 * - **Restart / Hibernate / Wake** — agents only (`canHibernate`); restart is
 *   hibernate-then-wake, never a reattach.
 * - **Remove from this list** — `detachSession`: ends nothing. Remembered, so the
 *   next poll does not put it straight back; the server screen's overview can.
 * - **End session** — `removeSession`, the kill. Asks first, naming what ends.
 *
 * Every verb reports its outcome here, beside itself.
 */
export function SessionActions({
  session,
  onClose,
  onRemoved,
}: {
  session: SessionV3;
  onClose: () => void;
  /** The row is gone (ended or removed) — the caller leaves its screen. */
  onRemoved: () => void;
}) {
  const target = useWorkspace((s) => s.targetOf(session.id));
  const server = useWorkspace((s) => s.serverOf(session.id));
  const live = useWorkspace((s) => s.sessions.find((x) => x.id === session.id)) ?? session;
  const renameSession = useWorkspace((s) => s.renameSession);
  const restartSession = useWorkspace((s) => s.restartSession);
  const hibernateSession = useWorkspace((s) => s.hibernateSession);
  const wakeSession = useWorkspace((s) => s.wakeSession);
  const detachSession = useWorkspace((s) => s.detachSession);
  const removeSession = useWorkspace((s) => s.removeSession);

  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(live.name);
  const [confirming, setConfirming] = useState<"end" | "detach" | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);

  useEffect(() => {
    if (!outcome?.ok) return;
    const t = window.setTimeout(() => setOutcome((o) => (o?.ok ? null : o)), 2500);
    return () => window.clearTimeout(t);
  }, [outcome]);

  const where = serverLabel(target);
  const agent = canHibernate(live.kind);

  const run = async (what: Exclude<Busy, null>, fn: () => Promise<string | null | void>, done: string) => {
    setBusy(what);
    setOutcome(null);
    try {
      const failed = await fn();
      setOutcome(failed ? { ok: false, text: failed } : { ok: true, text: done });
    } catch (e) {
      setOutcome({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const saveName = () => {
    const clean = name.trim();
    if (!clean) {
      setOutcome({ ok: false, text: "a name cannot be empty" });
      return;
    }
    renameSession(live.id, clean);
    setRenaming(false);
    setOutcome({ ok: true, text: "renamed" });
  };

  const detach = () => {
    if (server) setHidden(hiddenKey(server.id, reattachName(live)), true);
    detachSession(live.id);
    onRemoved();
  };

  const end = () => {
    removeSession(live.id);
    onRemoved();
  };

  return (
    <Sheet title={live.name} subtitle={`${KIND[live.kind] ?? live.kind} · ${where}`} onClose={onClose} variant="actions" label="Session actions">
      {confirming === "end" ? (
        <div className="m-confirm" role="alertdialog" aria-label="End this session">
          <p className="m-confirm-text">
            Ends <strong>{live.name}</strong> on {where} — {whatEnds(live)} stop running. This cannot be undone from here.
          </p>
          <div className="m-inline-actions">
            <button type="button" className="m-btn m-btn-danger" onClick={end}>
              End it
            </button>
            <button type="button" className="m-btn" onClick={() => setConfirming(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : confirming === "detach" ? (
        <div className="m-confirm" role="alertdialog" aria-label="Remove from this list">
          <p className="m-confirm-text">
            Stops showing <strong>{live.name}</strong> here. It keeps running on {where}; the server's overview can bring it back.
          </p>
          <div className="m-inline-actions">
            <button type="button" className="m-btn m-btn-primary" onClick={detach}>
              Remove from list
            </button>
            <button type="button" className="m-btn" onClick={() => setConfirming(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <ul className="m-actions">
          <li>
            {renaming ? (
              <div className="m-inline-form">
                <input
                  className="m-text"
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  aria-label="Session name"
                  spellCheck={false}
                  autoComplete="off"
                  enterKeyHint="done"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      saveName();
                    }
                  }}
                />
                <div className="m-inline-actions">
                  <button type="button" className="m-btn m-btn-primary" onClick={saveName}>
                    Save
                  </button>
                  <button
                    type="button"
                    className="m-btn"
                    onClick={() => {
                      setRenaming(false);
                      setName(live.name);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <Action label="Rename" body={live.kind === "terminal" ? "Renames it here and on the host, so other machines see the name too." : "Renames it in this list."} onClick={() => setRenaming(true)} disabled={busy !== null} />
            )}
          </li>
          {agent && !live.hibernated && (
            <>
              <li>
                <Action
                  label={busy === "restart" ? "Restarting…" : "Restart"}
                  body="Ends it and starts it again on the same conversation, with its permissions and model, on the newest rmux. A turn in progress stops."
                  disabled={busy !== null}
                  onClick={() => void run("restart", () => restartSession(live.id), "restarted — resuming the conversation")}
                />
              </li>
              <li>
                <Action
                  label={busy === "hibernate" ? "Hibernating…" : "Hibernate"}
                  body="Ends the process to free its memory and keeps the conversation. Wake it later."
                  disabled={busy !== null}
                  onClick={() => void run("hibernate", () => hibernateSession(live.id), "hibernated")}
                />
              </li>
            </>
          )}
          {agent && live.hibernated && (
            <li>
              <Action
                label={busy === "wake" ? "Waking…" : "Wake"}
                body="Starts it again on the same conversation."
                disabled={busy !== null}
                onClick={() =>
                  void run(
                    "wake",
                    async () => {
                      await api.sessionWake(target, reattachName(live));
                      wakeSession(live.id);
                    },
                    "awake",
                  )
                }
              />
            </li>
          )}
          <li>
            <Action
              label="Remove from this list"
              body={`Ends nothing — it keeps running on ${where}.`}
              disabled={busy !== null}
              onClick={() => setConfirming("detach")}
            />
          </li>
          <li>
            <Action
              label="End session…"
              body={`Stops it on ${where}. Asks first.`}
              danger
              disabled={busy !== null}
              onClick={() => setConfirming("end")}
            />
          </li>
        </ul>
      )}
      {outcome && (
        <p className={`m-outcome${outcome.ok ? "" : " m-error"}`} role={outcome.ok ? "status" : "alert"}>
          {outcome.ok ? outcome.text : `Didn't work: ${outcome.text}`}
        </p>
      )}
    </Sheet>
  );
}

function Action({
  label,
  body,
  onClick,
  disabled,
  danger,
}: {
  label: string;
  body: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className={`m-action${danger ? " m-action-danger" : ""}`}
      onClick={onClick}
      disabled={disabled}
      data-renderlint-ignore="button-text-wrap"
      data-renderlint-reason="A verb is its name and what it does."
    >
      <span className="m-choice-label">{label}</span>
      <span className="m-choice-body">{body}</span>
    </button>
  );
}
