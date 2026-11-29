import { api, hasBackend } from "./api";
import { isServerConnected } from "./git-branch";
import { isPrimaryWindow } from "./window-scope";
import { canHibernate } from "../components/SessionPower";
import { useWorkspace } from "./workspace";
import type { ServerId } from "./workspace-model";

/**
 * Mirror which sessions each server has hibernated (`rmux hibernate list`).
 *
 * The host decides on its own — auto-hibernation runs there with the app
 * closed, and a phone or another computer can hibernate too — so the rail and
 * the panes learn it here: a hibernated session's pane shows WAKE instead of a
 * terminal that would otherwise try to attach. The read is one small file on
 * the host, once a minute, only for a connected server that has an agent
 * session in this window, only while the window is visible.
 */
const EVERY_MS = 60_000;

let running = false;

export function startHibernateWatch(): () => void {
  if (!hasBackend() || !isPrimaryWindow() || running) return () => {};
  running = true;
  const inFlight = new Set<ServerId>();

  const tick = () => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const state = useWorkspace.getState();
    for (const server of state.servers) {
      const id = server.id;
      if (inFlight.has(id) || !isServerConnected(id)) continue;
      const projects = new Set(state.projects.filter((p) => p.serverId === id).map((p) => p.id));
      if (!state.sessions.some((s) => projects.has(s.projectId) && canHibernate(s.kind))) continue;
      inFlight.add(id);
      api
        .hostHibernated(server.target)
        .then((r) => {
          const names = Array.isArray(r?.hibernated) ? r.hibernated.map((h) => h.name).filter(Boolean) : [];
          useWorkspace.getState().markHibernated(id, names);
        })
        // An older agent without `hibernate`, or an unreachable host: no
        // answer, so nothing changes.
        .catch(() => {})
        .finally(() => inFlight.delete(id));
    }
  };

  const first = window.setTimeout(tick, 5_000);
  const timer = window.setInterval(tick, EVERY_MS);
  return () => {
    window.clearTimeout(first);
    window.clearInterval(timer);
    running = false;
  };
}
