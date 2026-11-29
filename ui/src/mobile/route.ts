import { useCallback, useEffect, useState } from "react";

/**
 * Which session or server is open, and in which view — kept in the URL
 * (`?s=<id>&v=terminal`, `?h=<server id>&t=performance`) so a phone's own Back
 * gesture goes back to the list, a reload reopens the same screen, and a check
 * harness can address each screen directly.
 */
export type View = "chat" | "terminal";
export type ServerTab = "overview" | "performance";
export type Route = { session: string | null; view: View; server: string | null; tab: ServerTab };

const MARK = "rmuxMobile";

function read(): Route {
  const q = new URLSearchParams(window.location.search);
  const session = q.get("s");
  return {
    session,
    view: q.get("v") === "terminal" ? "terminal" : "chat",
    server: session ? null : q.get("h"),
    tab: q.get("t") === "performance" ? "performance" : "overview",
  };
}

function href(r: Route): string {
  const q = new URLSearchParams();
  if (r.session) q.set("s", r.session);
  if (r.session && r.view === "terminal") q.set("v", "terminal");
  if (!r.session && r.server) q.set("h", r.server);
  if (!r.session && r.server && r.tab === "performance") q.set("t", "performance");
  const search = q.toString();
  return `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`;
}

const LIST: Route = { session: null, view: "chat", server: null, tab: "overview" };

export function useRoute() {
  const [route, setRoute] = useState<Route>(read);

  useEffect(() => {
    const onPop = () => setRoute(read());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const go = useCallback((next: Route) => {
    // From one opened screen to another (a session from the server screen),
    // replace rather than stack: Back always means "the list".
    const state = window.history.state as Record<string, unknown> | null;
    if (state?.[MARK]) window.history.replaceState({ [MARK]: true }, "", href(next));
    else window.history.pushState({ [MARK]: true }, "", href(next));
    setRoute(next);
  }, []);

  /** Open a session (a history entry, so Back returns to the list). */
  const open = useCallback((session: string) => go({ ...LIST, session }), [go]);

  /** Open a server's screen. */
  const openServer = useCallback((server: string, tab: ServerTab = "overview") => go({ ...LIST, server, tab }), [go]);

  /** Switch view in place — a toggle, not a place to go back from. */
  const setView = useCallback((view: View) => {
    setRoute((r) => {
      const next = { ...r, view };
      window.history.replaceState(window.history.state, "", href(next));
      return next;
    });
  }, []);

  const setTab = useCallback((tab: ServerTab) => {
    setRoute((r) => {
      const next = { ...r, tab };
      window.history.replaceState(window.history.state, "", href(next));
      return next;
    });
  }, []);

  /** Back to the list: undo our own entry when there is one, so the browser's
   *  history stays one step per screen. */
  const back = useCallback(() => {
    const state = window.history.state as Record<string, unknown> | null;
    if (state?.[MARK]) {
      window.history.back();
      return;
    }
    window.history.replaceState(null, "", href(LIST));
    setRoute(LIST);
  }, []);

  return { route, open, openServer, setView, setTab, back };
}
