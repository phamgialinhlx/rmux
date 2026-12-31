import { useEffect, useState } from "react";

import { isTauri } from "../lib/api";
import { syncNow, useWebSync } from "../lib/web-sync";
import { KeyVaultDialog } from "./KeyVaultDialog";

/**
 * The manual **Sync** button, in the footer beside Transfers.
 *
 * Sync is continuous already — this desktop pushes its workspace to the hub on
 * every change and pulls the operator's other Mac every few seconds. The button
 * is for the moment you want it *now* (just switched desks): it forces an
 * immediate push and pull on every web host. It also shows when the last pull
 * landed, so "is it syncing?" has a visible answer rather than a silent one.
 *
 * Desktop only: the push/pull driver (`web-sync.ts`) runs on the Tauri desktop.
 * A browser viewer merges on its own timer (`web-view-sync.ts`) and has no hub
 * of its own to push to, so the control would do nothing there.
 */
export function SyncControl() {
  const hosts = useWebSync((s) => s.hosts);
  const [spinning, setSpinning] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  // Re-render on a slow tick so the "Xs ago" label stays honest.
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 5_000);
    return () => clearInterval(t);
  }, []);

  if (!isTauri()) return null;

  const entries = Object.values(hosts);
  const lastPull = entries.reduce((m, h) => Math.max(m, h.lastPullAt ?? 0), 0);
  const lastError = entries.find((h) => h.lastError)?.lastError;

  const ago = (ms: number): string => {
    if (!ms) return "never";
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 5) return "just now";
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
  };

  const title = entries.length
    ? `Sync now · ${entries.length} host${entries.length > 1 ? "s" : ""} · last pull ${ago(lastPull)}${lastError ? ` · last error: ${lastError}` : ""}`
    : "Sync now (no rmux-web host found yet)";

  const run = () => {
    setSpinning(true);
    syncNow();
    // Purely cosmetic: the push/pull are fire-and-forget, so show motion briefly.
    setTimeout(() => setSpinning(false), 900);
  };

  return (
    <>
      <button
        type="button"
        className="chip"
        onClick={run}
        title={title}
        style={{ color: lastError ? "var(--st-blocked, var(--accent))" : undefined }}
      >
        <span style={{ display: "inline-block", transition: "transform .9s linear", transform: spinning ? "rotate(360deg)" : "none", marginRight: 4 }}>
          ⟳
        </span>
        SYNC
      </button>
      <button type="button" className="chip" onClick={() => setKeysOpen(true)} title="Sync SSH keys between your Macs (end-to-end encrypted)">
        KEYS
      </button>
      {keysOpen && <KeyVaultDialog onClose={() => setKeysOpen(false)} />}
    </>
  );
}
