import { useState } from "react";

import { api, type TargetRef } from "../lib/api";
import { useWorkspace } from "../lib/workspace";
import { serverLabel } from "../lib/mobile-sessions";
import { Sheet } from "./Sheet";
import type { Reach, SyncStatus } from "./live";

/** The list header's ⋯: the verbs that are about the list rather than one row. */
export function ListMenu({ onClose, onAddServer, onInfo }: { onClose: () => void; onAddServer: () => void; onInfo: () => void }) {
  return (
    <Sheet title="rmux" onClose={onClose} variant="actions" label="List menu">
      <ul className="m-actions">
        <li>
          <button type="button" className="m-action" onClick={onAddServer}>
            <span className="m-choice-label">Add a server</span>
            <span className="m-choice-body">Reach another machine over ssh from the web host.</span>
          </button>
        </li>
        <li>
          <button type="button" className="m-action" onClick={onInfo}>
            <span className="m-choice-label">Sync and servers</span>
            <span className="m-choice-body">What came from the desktop, and which servers answer.</span>
          </button>
        </li>
      </ul>
    </Sheet>
  );
}

/**
 * `user@host[:port]` → a target. The host goes to `ssh` verbatim — an alias from
 * the web host's `~/.ssh/config` works exactly as it does in a terminal there.
 */
export function parseServer(text: string): { target?: TargetRef; error?: string } {
  const t = text.trim();
  if (!t) return { error: "type user@host, or a host alias" };
  if (/\s/.test(t)) return { error: "no spaces — user@host[:port]" };
  const m = /^(?:([^@:/]+)@)?([^@:/]+)(?::(\d+))?$/.exec(t);
  if (!m) return { error: "use user@host[:port]" };
  const [, user, host, portText] = m;
  let port: number | undefined;
  if (portText !== undefined) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "the port must be 1–65535" };
  }
  return { target: { host: host!, ...(user ? { user } : {}), ...(port ? { port } : {}) } };
}

/**
 * Add a server, then *test* it with the same read the list polls with
 * (`host_sessions`) and say what happened, here, beside the button.
 */
export function AddServer({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const connectServer = useWorkspace((s) => s.connectServer);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const parsed = parseServer(text);

  const add = async () => {
    if (!parsed.target) {
      setOutcome({ ok: false, text: parsed.error ?? "not a server" });
      return;
    }
    setBusy(true);
    setOutcome(null);
    const label = serverLabel(parsed.target);
    connectServer(parsed.target);
    onAdded();
    try {
      const rows = await api.hostSessions(parsed.target);
      const n = Array.isArray(rows) ? rows.length : 0;
      setOutcome({ ok: true, text: `Added ${label} — the web host reached it; ${n} session${n === 1 ? "" : "s"} running there.` });
    } catch (e) {
      setOutcome({
        ok: false,
        text: `Added ${label}, but the web host could not reach it: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Add a server"
      subtitle="reached over ssh from the web host"
      onClose={onClose}
      footer={
        <button type="button" className="m-btn m-btn-primary m-btn-wide" disabled={busy || !parsed.target} onClick={() => void add()}>
          {busy ? "Connecting…" : "Add and test"}
        </button>
      }
    >
      <div className="m-form">
        <label className="m-field">
          <span className="m-field-label">Server</span>
          <input
            className="m-text m-mono"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setOutcome(null);
            }}
            placeholder="user@host:22"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            inputMode="url"
            enterKeyHint="go"
            aria-invalid={text.trim() !== "" && !parsed.target ? true : undefined}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void add();
              }
            }}
          />
        </label>
        {text.trim() !== "" && parsed.error && <p className="m-form-error">{parsed.error}</p>}
        <p className="m-note-inline">
          The web host connects with its own ssh keys and <span className="m-mono">~/.ssh/config</span> — an alias defined there works
          as typed.
        </p>
        {outcome && (
          <p className={`m-outcome${outcome.ok ? "" : " m-error"}`} role={outcome.ok ? "status" : "alert"}>
            {outcome.text}
          </p>
        )}
      </div>
    </Sheet>
  );
}

function when(ms?: number): string {
  if (!ms) return "an unknown time";
  const d = new Date(ms);
  const today = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === today.toDateString() ? `today at ${time}` : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${time}`;
}

/** What came from the desktop, and which servers the web host can reach. */
export function SyncInfo({
  sync,
  reach,
  onClose,
  onRetry,
  onOpenServer,
}: {
  sync: SyncStatus;
  reach: Record<string, Reach>;
  onClose: () => void;
  onRetry: (serverId: string) => void;
  onOpenServer: (serverId: string) => void;
}) {
  const servers = useWorkspace((s) => s.servers);
  const m = sync.memory;
  const synced = !!m.pushedAt;
  return (
    <Sheet title="Sync and servers" onClose={onClose}>
      <div className="m-form">
        <section className="m-section">
          <h2 className="m-section-head">From the desktop</h2>
          {synced ? (
            <>
              <p className="m-info-line">
                Synced from <strong>{m.from || "the desktop"}</strong> · {when(m.pushedAt)}
              </p>
              <p className="m-info-line">
                {m.counts?.servers ?? 0} server{m.counts?.servers === 1 ? "" : "s"} · {m.counts?.sessions ?? 0} session
                {m.counts?.sessions === 1 ? "" : "s"}
              </p>
              {(m.laptopOnly ?? 0) > 0 && (
                <p className="m-info-line">
                  {m.laptopOnly} session{m.laptopOnly === 1 ? " lives" : "s live"} on the laptop itself and can't be opened from here.
                </p>
              )}
            </>
          ) : (
            <p className="m-info-line">
              {sync.state === "unknown" ? "Checking…" : "Nothing synced from a desktop yet. The list shows what the servers here are running."}
            </p>
          )}
          {sync.state === "error" && (
            <p className="m-form-error" role="alert">
              The last sync check failed: {sync.error}
            </p>
          )}
        </section>

        <section className="m-section">
          <h2 className="m-section-head">Servers</h2>
          <ul className="m-cards" aria-label="Servers">
            {[...servers]
              .sort((a, b) => Number(b.id === "local") - Number(a.id === "local"))
              .map((sv) => {
                const r = reach[sv.id];
                const down = r && !r.ok;
                return (
                  <li key={sv.id} className="m-card">
                    <div className="m-card-head">
                      <span className="m-card-name">{serverLabel(sv.target)}</span>
                      <span className={`m-card-mem${down ? " m-error" : ""}`}>{!r ? "checking…" : down ? "not reachable" : "reachable"}</span>
                    </div>
                    {down && <p className="m-card-meta">{r.error}</p>}
                    <div className="m-card-actions">
                      <button type="button" className="m-btn m-btn-small" onClick={() => onOpenServer(sv.id)}>
                        Open
                      </button>
                      {down && (
                        <button type="button" className="m-btn m-btn-small" onClick={() => onRetry(sv.id)}>
                          Try again now
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
          </ul>
        </section>
      </div>
    </Sheet>
  );
}
