import { useCallback, useEffect, useMemo, useState } from "react";

import { api, hasBackend, type HostOverview as Overview, type TargetRef } from "../lib/api";
import { useWorkspace } from "../lib/workspace";
import { reattachName, type ServerId, type SessionKind } from "../lib/workspace-model";
import { PanelLoader } from "./PanelLoader";

/** The overview polls only while it is on screen (the tab is unmounted otherwise). */
const REFRESH_MS = 10_000;

/** Auto-hibernate choices. A closed, small set: segmented, never a dropdown. */
const AUTO_CHOICES: (number | null)[] = [null, 6, 12, 24, 48, 72];

/** The host reports the agent by name; anything else is a plain terminal. */
function asKind(kind: string): SessionKind {
  return kind === "claude" || kind === "codex" || kind === "pi" ? kind : "terminal";
}

function mem(bytes?: number | null): string {
  if (bytes == null) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} kB`;
}

function ago(seconds?: number | null): string | null {
  if (seconds == null) return null;
  if (seconds < 90) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

/**
 * Every rmux session on one server: what each is costing in memory, whether
 * anyone is looking at it, how long it has been idle — and the verbs that
 * follow from that: HIBERNATE (end the agent, keep the conversation), WAKE,
 * RESTART, KEEP AWAKE (never auto-hibernate), and the server's auto-hibernate
 * setting.
 *
 * All of it is the agent's own CLI on the host (`rmux overview`, `rmux
 * hibernate`, `rmux wake`), so this page, the phone and an agent in a session
 * all see and do the same thing. Memory is the session's whole process tree —
 * an agent is Node plus the helpers, MCP servers and test runners it started.
 *
 * A session this window shows goes through the store (its pane lets go first,
 * and a restart resumes with the pane's own settings); one it does not show is
 * handled on the host alone.
 */
export function HostOverview({ target, serverId }: { target: TargetRef; serverId: ServerId }) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  // One action in flight at a time, named by session; its outcome sits on its row.
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ session: string; message: string } | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoError, setAutoError] = useState<string | null>(null);

  const sessions = useWorkspace((s) => s.sessions);
  const adoptServerSession = useWorkspace((s) => s.adoptServerSession);
  const store = useWorkspace;
  const mine = useMemo(() => new Map(sessions.map((s) => [reattachName(s), s.id])), [sessions]);

  const load = useCallback(async () => {
    if (!hasBackend()) return;
    try {
      setData(await api.hostOverview(target));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [target]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (session: string, run: () => Promise<string | null | void>) => {
    setBusy(session);
    setRowError(null);
    try {
      const failed = await run();
      if (failed) setRowError({ session, message: failed });
    } catch (e) {
      setRowError({ session, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
      void load();
    }
  };

  const hibernate = (name: string) =>
    act(name, async () => {
      const id = mine.get(name);
      if (id) return store.getState().hibernateSession(id);
      await api.sessionHibernate(target, name);
    });
  const restart = (name: string) =>
    act(name, async () => {
      const id = mine.get(name);
      if (id) return store.getState().restartSession(id);
      await api.sessionHibernate(target, name, { reason: "restart" });
      await api.sessionWake(target, name);
    });
  const wake = (name: string) =>
    act(name, async () => {
      await api.sessionWake(target, name);
      const id = mine.get(name);
      if (id) store.getState().wakeSession(id);
    });
  const keepAwake = (name: string, never: boolean) =>
    act(name, async () => {
      await api.hibernateNever(target, name, never);
    });
  const setAuto = async (hours: number | null) => {
    setAutoBusy(true);
    setAutoError(null);
    try {
      await api.hibernateAuto(target, hours);
      await load();
    } catch (e) {
      setAutoError(e instanceof Error ? e.message : String(e));
    } finally {
      setAutoBusy(false);
    }
  };

  if (error && !data) {
    return (
      <p className="data px-4 py-3 text-[11px] leading-relaxed" style={{ color: "rgb(var(--primary))" }}>
        {error}
      </p>
    );
  }
  if (!data) return <PanelLoader variant="rows" phase="MEASURING SESSIONS" rows={5} />;

  const running = [...data.sessions].sort((a, b) => (b.memory ?? 0) - (a.memory ?? 0));
  const largest = Math.max(1, ...running.map((s) => s.memory ?? 0));
  const freed = data.hibernated.reduce((n, h) => n + (h.memory ?? 0), 0);
  const auto = data.auto.afterHours ?? null;

  const rowErr = (name: string) =>
    rowError?.session === name ? (
      <span className="micro block truncate" style={{ color: "rgb(var(--primary))" }} title={rowError.message}>
        {rowError.message}
      </span>
    ) : null;

  const nameCell = (session: string, alias?: string | null) => (
    <span className="data block truncate text-[12px]" style={{ color: "var(--text)" }} title={session}>
      {alias ?? session}
    </span>
  );

  return (
    <div className="flex flex-col">
      {/* The answer to "where is my RAM going", first. */}
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b px-4 py-2" style={{ borderColor: "var(--border)" }}>
        <span className="data text-[12px]" style={{ color: "var(--text)" }}>
          {mem(data.sessionMemory)} in {running.length} session{running.length === 1 ? "" : "s"}
        </span>
        {data.host.memTotal != null && (
          <span className="micro" style={{ color: "var(--text-soft)" }}>
            host {mem((data.host.memTotal ?? 0) - (data.host.memAvailable ?? 0))} used of {mem(data.host.memTotal)}
          </span>
        )}
        {data.hibernated.length > 0 && (
          <span className="micro" style={{ color: "var(--text-soft)" }}>
            ☾ {data.hibernated.length} hibernated · {mem(freed)} freed
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2" style={{ borderColor: "var(--border)" }}>
        <span className="micro" style={{ color: "var(--text-soft)" }}>
          AUTO-HIBERNATE IDLE AGENTS
        </span>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Auto-hibernate after">
          {AUTO_CHOICES.map((h) => (
            <button
              key={h ?? "off"}
              type="button"
              role="radio"
              className="chip"
              aria-checked={auto === h}
              aria-pressed={auto === h}
              disabled={autoBusy}
              onClick={() => void setAuto(h)}
            >
              {h == null ? "OFF" : `${h}H`}
            </button>
          ))}
        </div>
        <span className="micro" style={{ color: autoError ? "rgb(var(--primary))" : "var(--text-faint)" }}>
          {autoBusy
            ? "saving…"
            : autoError
              ? autoError
              : auto == null
                ? "off — nothing is hibernated unless you ask"
                : `Claude and pi sessions idle ${auto}h with no window open; never one that is working or waiting on you`}
        </span>
      </div>

      {running.length === 0 && data.hibernated.length === 0 && (
        <p className="micro px-4 py-3" style={{ color: "var(--text-faint)" }}>
          no rmux sessions on this host
        </p>
      )}

      {running.map((s) => {
        const inRail = mine.has(s.session);
        const share = (s.memory ?? 0) / largest;
        const meta = [
          s.kind,
          s.status !== "unknown" ? s.status : null,
          s.idleSeconds != null ? `idle ${ago(s.idleSeconds)}` : null,
          s.attached ? "open in a window" : "no window",
          s.cwd,
        ]
          .filter(Boolean)
          .join(" · ");
        const isBusy = busy === s.session;
        return (
          <div key={s.session} className="flex items-center gap-3 border-b px-4 py-[6px]" style={{ borderColor: "var(--border)" }}>
            <span
              className="round shrink-0"
              title={s.attached ? "a window is attached" : "no window attached"}
              style={{ width: 7, height: 7, background: s.attached ? "rgb(var(--busy))" : "var(--text-faint)" }}
            />
            <div className="flex min-w-0 flex-1 flex-col">
              {nameCell(s.session, s.alias)}
              <span className="micro truncate" style={{ color: "var(--text-faint)" }} title={meta}>
                {meta}
              </span>
              {rowErr(s.session)}
            </div>
            <span className="data w-[56px] shrink-0 text-right text-[11px] tabular-nums" style={{ color: "var(--text-soft)" }}>
              {s.cpu != null ? `${s.cpu.toFixed(0)}%` : "—"}
            </span>
            <div className="flex w-[110px] shrink-0 flex-col items-end gap-[2px]">
              <span className="data text-[11px] tabular-nums" style={{ color: "var(--text)" }}>
                {mem(s.memory)}
              </span>
              <span className="block h-[3px] w-full" style={{ background: "var(--border)" }}>
                <span className="block h-full" style={{ width: `${Math.round(share * 100)}%`, background: "rgb(var(--primary) / 0.7)" }} />
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {isBusy ? (
                <span className="micro" style={{ color: "var(--text-soft)" }}>
                  WORKING…
                </span>
              ) : (
                <>
                  {s.hibernatable && (
                    <>
                      <button type="button" className="chip" disabled={busy !== null} onClick={() => void hibernate(s.session)} title="End the agent to free its memory; opening it later resumes the same conversation">
                        HIBERNATE
                      </button>
                      <button type="button" className="chip" disabled={busy !== null} onClick={() => void restart(s.session)} title="End it and start it again on the same conversation">
                        RESTART
                      </button>
                      <button
                        type="button"
                        className="chip"
                        aria-pressed={s.never}
                        disabled={busy !== null}
                        onClick={() => void keepAwake(s.session, !s.never)}
                        title={s.never ? "Never auto-hibernated — click to allow it" : "Never auto-hibernate this session"}
                      >
                        KEEP AWAKE
                      </button>
                    </>
                  )}
                  {inRail ? (
                    <span className="micro" style={{ color: "var(--text-faint)" }}>
                      IN RAIL
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="chip"
                      disabled={busy !== null}
                      title={`Open ${s.session} in the rail — it keeps running either way`}
                      onClick={() => adoptServerSession(serverId, s.session, asKind(s.kind), s.alias ?? undefined, s.cwd ?? undefined)}
                    >
                      ATTACH
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })}

      {data.hibernated.map((h) => {
        const isBusy = busy === h.session;
        const meta = [h.kind, `hibernated ${ago(Math.max(0, Date.now() / 1000 - h.hibernatedAt))} ago`, h.reason === "auto" ? "auto" : null, h.cwd]
          .filter(Boolean)
          .join(" · ");
        return (
          <div key={h.session} className="flex items-center gap-3 border-b px-4 py-[6px]" style={{ borderColor: "var(--border)", opacity: 0.85 }}>
            <span className="micro w-[7px] shrink-0" style={{ color: "var(--text-faint)" }} title="hibernated">
              ☾
            </span>
            <div className="flex min-w-0 flex-1 flex-col">
              {nameCell(h.session, h.alias)}
              <span className="micro truncate" style={{ color: "var(--text-faint)" }} title={meta}>
                {meta}
              </span>
              {rowErr(h.session)}
            </div>
            <span className="micro w-[166px] shrink-0 text-right" style={{ color: "var(--text-faint)" }}>
              {h.memory != null ? `${mem(h.memory)} freed` : ""}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {isBusy ? (
                <span className="micro" style={{ color: "var(--text-soft)" }}>
                  WAKING…
                </span>
              ) : (
                <>
                  <button type="button" className="chip" disabled={busy !== null} onClick={() => void wake(h.session)} title="Start it again on the same conversation">
                    WAKE
                  </button>
                  {!mine.has(h.session) && (
                    <button
                      type="button"
                      className="chip"
                      disabled={busy !== null}
                      title="Show it in the rail; opening it wakes it"
                      onClick={() => adoptServerSession(serverId, h.session, asKind(h.kind), h.alias ?? undefined, h.cwd ?? undefined)}
                    >
                      ATTACH
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
