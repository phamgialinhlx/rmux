import { useEffect, type ComponentType } from "react";

import { Workbench } from "./screens/Workbench";
import { SshPrompt } from "./components/SshPrompt";
import { SshKeyOffer } from "./components/SshKeyOffer";
import { hasBackend } from "./lib/api";
import { isWeb } from "./lib/bridge";
import type { SidebarProps } from "./components/WorkspaceRail";
import { isMac } from "./lib/shortcuts";
import { requestQuickSwitch } from "./lib/quick-switch";
import { startControlBridge } from "./lib/control";
import { startNotifications } from "./lib/notify";

/**
 * **There is no login gate.**
 *
 * rmux is a working IDE with no account at all: terminals, files and Claude are a
 * direct SSH connection from this machine to the target. The app opens straight
 * into the workbench.
 *
 * `Sidebar` lets the new UI (`next/App.tsx`) replace that one area.
 */
export function App({ Sidebar }: { Sidebar?: ComponentType<SidebarProps> }) {
  // rmux's backend face. Started here rather than lazily, because a client is
  // free to connect before the operator has touched anything — and it must find
  // the session list already mirrored rather than empty.
  useEffect(() => startControlBridge(), []);

  // Nothing acted on the status the rail already tracked, so a session that
  // finished while the operator was elsewhere sat idle until someone looked.
  useEffect(() => startNotifications(), []);

  // ⌘K / Ctrl+K opens the quick switcher **in the browser build**. The native
  // app binds this through the shortcut table — and off macOS that is
  // `Mod+Shift+G`, not Ctrl+K, because a focused xterm claims every Ctrl chord
  // (see `shortcuts.ts`). A first-time visitor in a browser has never opened
  // that table, and ⌘K/Ctrl+K is the chord the macOS build and every editor
  // already use, so the web build wires it directly. Capture phase with
  // `stopImmediatePropagation` so a focused web terminal does not eat `^K`
  // first; it still yields to an ordinary text field or Monaco, which bind ⌘K
  // themselves — but fires over a terminal, which is the whole point.
  useEffect(() => {
    if (!isWeb()) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac() ? e.metaKey : e.ctrlKey;
      if (!mod || e.shiftKey || e.altKey) return;
      if (e.key !== "k" && e.key !== "K") return;
      const el = document.activeElement as HTMLElement | null;
      if (el) {
        const typing = el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
        if (typing && el.closest(".xterm") === null) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      requestQuickSwitch();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  return (
    <>
      <Workbench Sidebar={Sidebar} />
      {/* Mounted above everything: ssh can ask for a credential at any moment,
          including while working locally. */}
      {hasBackend() && <SshPrompt />}
      {hasBackend() && <SshKeyOffer />}
    </>
  );
}
