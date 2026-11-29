import { useCallback, useEffect, useMemo, useState } from "react";

import { api, type HostOverview, type MetricsSample, type ProcessInfo, type TargetRef } from "../lib/api";
import { useWorkspace } from "../lib/workspace";
import { reattachName, type SessionKind } from "../lib/workspace-model";
import { serverLabel } from "../lib/mobile-sessions";
import { hiddenKey, setHidden } from "../lib/mobile-sync";
import { PanelLoader } from "../components/PanelLoader";
import { BackIcon, PlusIcon } from "./icons";
import type { Reach } from "./live";
import type { ServerTab } from "./route";

/** The overview polls only while it is on screen. */
const OVERVIEW_MS = 10_000;
/** Host metrics, as the desktop's HOST instrument polls them. */
const SAMPLE_MS = 2_000;
/** Processes are heavier to read; every third sample. */
const PROCESS_EVERY = 3;
/** Three missed samples: one blip is not an outage. */
const STALE_AFTER_MS = 6_000;

const AUTO_CHOICES: (number | null)[] = [null, 6, 12, 24, 48, 72];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

function rate(bps: number | null): string {
  if (bps == null) return "—";
  if (bps >= 1024 ** 2) return `${(bps / 1024 ** 2).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${Math.round(bps / 1024)} kB/s`;
  return `${Math.round(bps)} B/s`;
}

/**
 * One server: what its sessions cost (OVERVIEW — `rmux overview` on the host,
 * the same page the desktop's HOST › OVERVIEW shows) and how the machine is
 * doing (PERFORMANCE — the desktop's HOST instrument). Each polls only while
 * its tab is on screen and the page is visible.
 */
export function ServerScreen({
  serverId,
  tab,
  reach,
  onTab,
  onBack,
  onOpen,
  onNewSession,
  onRetry,
}: {
  serverId: string;
  tab: ServerTab;
  reach?: Reach;
  onTab: (t: ServerTab) => void;
  onBack: () => void;
  onOpen: (sessionId: string) => void;
  onNewSession: (serverId: string) => void;
  onRetry: (serverId: string) => void;
}) {
  const server = useWorkspace((s) => s.servers.find((x) => x.id === serverId));

  if (!server) {
    return (
      <div className="m-chat-screen">
        <header className="m-top">
          <button type="button" className="m-icon-btn m-back" onClick={onBack} aria-label="Back to sessions">
            <BackIcon />
          </button>
          <h1 className="m-title">Server not found</h1>
        </header>
        <div className="m-empty">
          <p className="m-empty-title">That server is not in this browser's workspace</p>
          <p className="m-empty-body">Go back to the list to pick another.</p>
        </div>
      </div>
    );
  }

  const label = serverLabel(server.target);
  const unreachable = reach && !reach.ok;

  return (
    <div className="m-chat-screen">
      <header className="m-top">
        <button type="button" className="m-icon-btn m-back" onClick={onBack} aria-label="Back to sessions">
          <BackIcon />
        </button>
        <div className="m-heading">
          <h1 className="m-title">{label}</h1>
          <p className="m-subtitle">
            <span className="m-subtitle-text">
              {serverId === "local" ? "the machine serving this page" : unreachable ? "not reachable from the web host" : "over ssh from the web host"}
            </span>
          </p>
        </div>
        <button type="button" className="m-icon-btn" onClick={() => onNewSession(serverId)} aria-label={`New session on ${label}`} title="New session here">
          <PlusIcon />
        </button>
      </header>

      <div className="m-tabs" role="tablist" aria-label="Server views">
        {(["overview", "performance"] as const).map((t) => (
          <button key={t} type="button" role="tab" className="m-tab" aria-selected={tab === t} onClick={() => onTab(t)}>
            {t === "overview" ? "Overview" : "Performance"}
          </button>
        ))}
      </div>

      <div className="m-screen-scroll">
        {unreachable && (
          <div className="m-alert" role="alert">
            <p>
              The web host could not reach {label}: {reach.error}
            </p>
            <p className="m-alert-sub">
              It may be on a network only your laptop is on. Retried every {Math.round((reach.backoff ?? 60_000) / 60_000)} min; its overview and performance show once it answers.
            </p>
            <button type="button" className="m-btn" onClick={() => onRetry(serverId)}>
              Try again now
            </button>
          </div>
        )}
        {/* Not polled while unreachable: the list's backoff decides when to try
            again, and an overview polling a dead host every 10s is the very
            thing the backoff exists to stop. */}
        {unreachable ? null : tab === "overview" ? (
          <Overview key={serverId} serverId={serverId} target={server.target} onOpen={onOpen} />
        ) : (
          <Performance key={serverId} target={server.target} />
        )}
      </div>
    </div>
  );
}

function Overview({ serverId, target, onOpen }: { serverId: string; target: TargetRef; onOpen: (id: string) => void }) {
  const [data, setData] = useState<HostOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ session: string; message: string } | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoError, setAutoError] = useState<string | null>(null);

  const sessions = useWorkspace((s) => s.sessions);
  const projects = useWorkspace((s) => s.projects);
  const adoptServerSession = useWorkspace((s) => s.adoptServerSession);
  // Rows of *this* server already in the list, by daemon name.
  const mine = useMemo(() => {
    const here = new Set(projects.filter((p) => p.serverId === serverId).map((p) => p.id));
    return new Map(sessions.filter((s) => here.has(s.projectId)).map((s) => [reattachName(s), s.id]));
  }, [sessions, projects, serverId]);

  const load = useCallback(async () => {
    try {
      setData(await api.hostOverview(target));
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, [target]);

  useEffect(() => {
    let timer: number | undefined;
    const start = () => {
      if (timer !== undefined) return;
      void load();
      timer = window.setInterval(() => void load(), OVERVIEW_MS);
    };
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const onVis = () => (document.visibilityState === "visible" ? start() : stop());
    document.addEventListener("visibilitychange", onVis);
    if (document.visibilityState === "visible") start();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [load]);

  const act = async (session: string, run: () => Promise<string | null | void>) => {
    setBusy(session);
    setRowError(null);
    try {
      const failed = await run();
      if (failed) setRowError({ session, message: failed });
    } catch (e) {
      setRowError({ session, message: errText(e) });
    } finally {
      setBusy(null);
      void load();
    }
  };

  // A session in the list goes through the store (its pane lets go first, and a
  // restart resumes with its own settings); one it does not show, on the host alone.
  const store = useWorkspace;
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
  const attach = (name: string, kind: string, alias?: string | null, cwd?: string | null) => {
    // The way back from "Remove from this list".
    setHidden(hiddenKey(serverId, name), false);
    onOpen(adoptServerSession(serverId, name, asKind(kind), alias ?? undefined, cwd ?? undefined));
  };
  const setAuto = async (hours: number | null) => {
    setAutoBusy(true);
    setAutoError(null);
    try {
      await api.hibernateAuto(target, hours);
      await load();
    } catch (e) {
      setAutoError(errText(e));
    } finally {
      setAutoBusy(false);
    }
  };

  if (error && !data) {
    return (
      <p className="m-form-error m-pad" role="alert">
        Couldn't read the overview: {error}
      </p>
    );
  }
  if (!data) return <PanelLoader variant="rows" phase="Measuring sessions" rows={5} />;

  const running = [...data.sessions].sort((a, b) => (b.memory ?? 0) - (a.memory ?? 0));
  const largest = Math.max(1, ...running.map((s) => s.memory ?? 0));
  const freed = data.hibernated.reduce((n, h) => n + (h.memory ?? 0), 0);
  const auto = data.auto.afterHours ?? null;
  const used = data.host.memTotal != null ? (data.host.memTotal ?? 0) - (data.host.memAvailable ?? 0) : null;

  const rowErr = (name: string) =>
    rowError?.session === name ? (
      <p className="m-form-error" role="alert">
        {rowError.message}
      </p>
    ) : null;

  return (
    <div className="m-overview">
      {error && (
        <p className="m-note-inline" role="status">
          Last refresh failed: {error}. Showing what was last read.
        </p>
      )}
      <section className="m-stat-row" aria-label="Memory">
        <div className="m-stat">
          <span className="m-stat-value">{mem(data.sessionMemory)}</span>
          <span className="m-stat-label">
            in {running.length} session{running.length === 1 ? "" : "s"}
          </span>
        </div>
        {used != null && (
          <div className="m-stat">
            <span className="m-stat-value">{mem(used)}</span>
            <span className="m-stat-label">host used of {mem(data.host.memTotal)}</span>
          </div>
        )}
        {data.hibernated.length > 0 && (
          <div className="m-stat">
            <span className="m-stat-value">{data.hibernated.length}</span>
            <span className="m-stat-label">hibernated · {mem(freed)} freed</span>
          </div>
        )}
      </section>

      <section className="m-section">
        <h2 className="m-section-head">Auto-hibernate idle agents</h2>
        <div className="m-seg" role="radiogroup" aria-label="Auto-hibernate after">
          {AUTO_CHOICES.map((h) => (
            <button
              key={h ?? "off"}
              type="button"
              role="radio"
              aria-checked={auto === h}
              aria-pressed={auto === h}
              disabled={autoBusy}
              onClick={() => void setAuto(h)}
            >
              {h == null ? "Off" : `${h}h`}
            </button>
          ))}
        </div>
        <p className={`m-note-inline${autoError ? " m-error" : ""}`} role={autoError ? "alert" : "status"}>
          {autoBusy
            ? "saving…"
            : autoError
              ? autoError
              : auto == null
                ? "Off — nothing is hibernated unless you ask."
                : `Claude and pi sessions idle ${auto}h with no window open; never one that is working or waiting on you.`}
        </p>
      </section>

      <section className="m-section">
        <h2 className="m-section-head">Sessions</h2>
        {running.length === 0 && data.hibernated.length === 0 && <p className="m-note-inline">No rmux sessions on this host.</p>}
        {/* The scrolling element carries its own ceiling. */}
        <ul className="m-cards" aria-label="Sessions on this server">
          {running.map((s) => {
            const inList = mine.get(s.session);
            const meta = [
              s.kind,
              s.status !== "unknown" ? s.status : null,
              s.idleSeconds != null ? `idle ${ago(s.idleSeconds)}` : null,
              s.attached ? "open in a window" : "no window",
            ]
              .filter(Boolean)
              .join(" · ");
            const isBusy = busy === s.session;
            return (
              <li key={s.session} className="m-card">
                <div className="m-card-head">
                  <span className="m-card-name" title={s.session}>
                    {s.alias ?? s.session}
                  </span>
                  <span className="m-card-mem">{mem(s.memory)}</span>
                </div>
                <span className="m-bar" aria-hidden="true">
                  <span style={{ width: `${Math.round(((s.memory ?? 0) / largest) * 100)}%` }} />
                </span>
                <p className="m-card-meta">
                  {meta}
                  {s.cpu != null ? ` · ${s.cpu.toFixed(0)}% CPU` : ""}
                </p>
                {s.cwd && <p className="m-card-meta m-mono">{s.cwd}</p>}
                {rowErr(s.session)}
                <div className="m-card-actions">
                  {isBusy ? (
                    <span className="m-note-inline">working…</span>
                  ) : (
                    <>
                      {inList ? (
                        <button type="button" className="m-btn m-btn-small" onClick={() => onOpen(inList)}>
                          Open
                        </button>
                      ) : (
                        <button type="button" className="m-btn m-btn-small" disabled={busy !== null} onClick={() => attach(s.session, s.kind, s.alias, s.cwd)}>
                          Add to list
                        </button>
                      )}
                      {s.hibernatable && (
                        <>
                          <button type="button" className="m-btn m-btn-small" disabled={busy !== null} onClick={() => void hibernate(s.session)}>
                            Hibernate
                          </button>
                          <button type="button" className="m-btn m-btn-small" disabled={busy !== null} onClick={() => void restart(s.session)}>
                            Restart
                          </button>
                          <button
                            type="button"
                            className="m-btn m-btn-small"
                            aria-pressed={s.never}
                            disabled={busy !== null}
                            onClick={() => void keepAwake(s.session, !s.never)}
                          >
                            {s.never ? "Kept awake" : "Keep awake"}
                          </button>
                        </>
                      )}
                    </>
                  )}
                </div>
              </li>
            );
          })}
          {data.hibernated.map((h) => {
            const isBusy = busy === h.session;
            const inList = mine.get(h.session);
            return (
              <li key={h.session} className="m-card m-card-asleep">
                <div className="m-card-head">
                  <span className="m-card-name" title={h.session}>
                    ☾ {h.alias ?? h.session}
                  </span>
                  <span className="m-card-mem">{h.memory != null ? `${mem(h.memory)} freed` : ""}</span>
                </div>
                <p className="m-card-meta">
                  {[h.kind, `hibernated ${ago(Math.max(0, Date.now() / 1000 - h.hibernatedAt))} ago`, h.reason === "auto" ? "auto" : null]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                {h.cwd && <p className="m-card-meta m-mono">{h.cwd}</p>}
                {rowErr(h.session)}
                <div className="m-card-actions">
                  {isBusy ? (
                    <span className="m-note-inline">waking…</span>
                  ) : (
                    <>
                      <button type="button" className="m-btn m-btn-small" disabled={busy !== null} onClick={() => void wake(h.session)}>
                        Wake
                      </button>
                      {inList ? (
                        <button type="button" className="m-btn m-btn-small" onClick={() => onOpen(inList)}>
                          Open
                        </button>
                      ) : (
                        <button type="button" className="m-btn m-btn-small" disabled={busy !== null} onClick={() => attach(h.session, h.kind, h.alias, h.cwd)}>
                          Add to list
                        </button>
                      )}
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

function Performance({ target }: { target: TargetRef }) {
  const [sample, setSample] = useState<MetricsSample | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [processes, setProcesses] = useState<ProcessInfo[] | null>(null);
  const [, tick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let n = 0;
    const read = async () => {
      try {
        const next = await api.metricsSample(target);
        if (cancelled) return;
        setSample(next);
        setError(null);
        setLastOkAt(Date.now());
      } catch (e) {
        if (!cancelled) setError(errText(e));
      }
      if (n++ % PROCESS_EVERY === 0) {
        try {
          const list = await api.metricsProcesses(target, "cpu", 8);
          if (!cancelled) setProcesses(Array.isArray(list) ? list : []);
        } catch {
          // The headline numbers still say whether the host is answering.
        }
      }
      if (!cancelled) tick((x) => x + 1);
    };
    const start = () => {
      if (timer !== undefined) return;
      void read();
      timer = window.setInterval(() => void read(), SAMPLE_MS);
    };
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const onVis = () => (document.visibilityState === "visible" ? start() : stop());
    document.addEventListener("visibilitychange", onVis);
    if (document.visibilityState === "visible") start();
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [target]);

  if (!sample) {
    return error ? (
      <p className="m-form-error m-pad" role="alert">
        Couldn't read the host: {error}
      </p>
    ) : (
      <PanelLoader variant="rows" phase="Reading the host" rows={4} />
    );
  }

  const memPct = sample.memoryTotalBytes ? (sample.memoryUsedBytes / sample.memoryTotalBytes) * 100 : 0;
  const loadPct = sample.cores ? Math.min(100, (sample.loadAverage / sample.cores) * 100) : 0;
  const age = lastOkAt ? Date.now() - lastOkAt : 0;
  const stale = age > STALE_AFTER_MS;

  return (
    <div className="m-overview">
      <p className={`m-note-inline${stale ? " m-error" : ""}`} role="status">
        {sample.hostname} · up {ago(sample.uptimeSeconds)}
        {stale ? ` · stale — no reading for ${Math.round(age / 1000)}s${error ? ` (${error})` : ""}` : " · live"}
      </p>
      <section className="m-meters" aria-label="Host metrics">
        <Meter label="CPU" value={sample.cpuPercent != null ? `${sample.cpuPercent.toFixed(0)}%` : "measuring…"} pct={sample.cpuPercent ?? 0} />
        <Meter label="Memory" value={`${mem(sample.memoryUsedBytes)} of ${mem(sample.memoryTotalBytes)}`} pct={memPct} />
        <Meter label="Load" value={`${sample.loadAverage.toFixed(2)} on ${sample.cores} core${sample.cores === 1 ? "" : "s"}`} pct={loadPct} />
        <div className="m-meter">
          <div className="m-meter-head">
            <span className="m-meter-label">Network</span>
            <span className="m-meter-value">
              ↓ {rate(sample.netRxBps)} · ↑ {rate(sample.netTxBps)}
            </span>
          </div>
        </div>
      </section>
      <section className="m-section">
        <h2 className="m-section-head">Top processes</h2>
        {processes === null ? (
          <PanelLoader variant="inline" phase="Reading processes" />
        ) : processes.length === 0 ? (
          <p className="m-note-inline">No processes reported.</p>
        ) : (
          <ul className="m-procs" aria-label="Top processes by CPU">
            {processes.map((p) => (
              <li key={p.pid} className="m-proc">
                <span className="m-proc-name m-mono">{p.name}</span>
                <span className="m-proc-num">{(p.cpuPercent / Math.max(1, sample.cores)).toFixed(0)}% CPU</span>
                <span className="m-proc-num">{p.memoryPercent.toFixed(1)}% mem</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Meter({ label, value, pct }: { label: string; value: string; pct: number }) {
  return (
    <div className="m-meter">
      <div className="m-meter-head">
        <span className="m-meter-label">{label}</span>
        <span className="m-meter-value">{value}</span>
      </div>
      <span className="m-bar" aria-hidden="true">
        <span style={{ width: `${Math.max(0, Math.min(100, Math.round(pct)))}%` }} />
      </span>
    </div>
  );
}
