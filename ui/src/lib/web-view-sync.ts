import { isTauri } from "./api";
import { isWeb, webGetJson } from "./bridge";
import { isSyncDoc, loadHidden, loadMemory, mergeSync, saveMemory } from "./mobile-sync";
import { useWorkspace } from "./workspace";
import type { Project, Server, SessionV3 } from "./workspace-model";

/**
 * Keep the **desktop bundle opened in a browser** current with the host.
 *
 * The browser build seeds its workspace exactly once, from `/api/seed`, and
 * then `localStorage` is frozen — `seedWebStorage` never overwrites a key it
 * already has (`bridge.ts`). So a project created on the rmux-web host *after*
 * this browser first loaded never appeared, no matter how fresh the server's
 * data was: the live-merge of `/api/sync` existed only in the phone bundle
 * (`mobile/live.ts`). This is that merge, for the desktop-in-a-browser case.
 *
 * It reuses the phone's pure `mergeSync` and the store's `applyMobileSync`, so
 * there is one definition of "fold the host's pushed workspace into mine". A
 * browser is a *viewer* — it has no authoritative local workspace to defend —
 * which is why calling `applyMobileSync` here is correct though it is refused
 * on the real (Tauri) desktop, where the local workspace is the source of
 * truth. Nothing here kills a session: dropped rows leave through
 * `detachSession`, and the layout is renormalised by the store.
 *
 * Browser only. On the Tauri desktop this is a no-op — `web-sync.ts` runs the
 * push side there instead.
 */

/** While the tab is visible. The host's own status stream is faster; this only
 *  needs to catch new/removed projects and sessions. */
const POLL_MS = 8_000;

async function pullOnce(): Promise<void> {
  let doc: unknown;
  try {
    doc = await webGetJson<unknown>("/api/sync");
  } catch {
    return; // Offline or a blip: the next tick tries again.
  }
  if (doc === null || !isSyncDoc(doc)) return;
  const ws = useWorkspace.getState();
  const result = mergeSync(ws, doc, loadMemory(), loadHidden());
  if (result.changed) {
    ws.applyMobileSync({
      servers: result.servers as Server[],
      projects: result.projects as Project[],
      sessions: result.sessions as unknown as SessionV3[],
      dropped: result.dropped,
    });
  }
  saveMemory(result.memory);
}

export function startWebViewSync(): () => void {
  // Only the browser viewer. The Tauri desktop is the source of truth and
  // pushes instead (`web-sync.ts`); a plain design tab has no server to call.
  if (isTauri() || !isWeb()) return () => {};

  let stopped = false;
  const tick = () => {
    if (stopped || document.hidden) return;
    void pullOnce();
  };

  void pullOnce(); // At once, so a stale seed is corrected on this load.
  const timer = setInterval(tick, POLL_MS);
  // A tab left in the background stops polling; catch up the moment it returns.
  const onVisible = () => {
    if (!document.hidden) void pullOnce();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
  };
}
