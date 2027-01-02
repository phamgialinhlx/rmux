import { useState } from "react";

import { webSyncApi } from "../lib/api";
import { webHostServers } from "../lib/web-sync";

/**
 * Sync your rmux SSH keys between Macs, end-to-end encrypted.
 *
 * The keys are encrypted on this Mac with a passphrase you choose; only the
 * ciphertext is stored on the hub (`.107`). Your other Mac downloads it and
 * decrypts with the **same passphrase**. The hub never sees a key or the
 * passphrase in the clear.
 *
 * Flow: on the Mac that has the keys, type a passphrase and **Upload**. On the
 * other Mac, type the same passphrase and **Download** — the keys land in
 * `~/.ssh` with the right permissions. Only `rmux_*` keys travel; your own
 * `id_ed25519` is never touched.
 */
export function KeyVaultDialog({ onClose }: { onClose: () => void }) {
  const hubs = webHostServers();
  const hub = hubs[0];
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState<"" | "up" | "down">("");
  const [ok, setOk] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const run = async (dir: "up" | "down") => {
    if (!hub || !passphrase || busy) return;
    setBusy(dir);
    setOk(null);
    setErr(null);
    try {
      if (dir === "up") {
        const r = await webSyncApi.keyVaultPush(hub.target, passphrase);
        setOk(`Encrypted and uploaded ${r.count} key${r.count === 1 ? "" : "s"}. On your other Mac, use the same passphrase and Download.`);
      } else {
        const r = await webSyncApi.keyVaultPull(hub.target, passphrase);
        setOk(
          r.installed.length
            ? `Installed ${r.installed.length} key${r.installed.length === 1 ? "" : "s"} into ~/.ssh.`
            : "The vault held no keys.",
        );
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Sync SSH keys"
      onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgb(0 0 0 / 0.4)", display: "grid", placeItems: "center", zIndex: 1000 }}
    >
      <div
        className="window"
        onClick={(e) => e.stopPropagation()}
        style={{ width: 420, maxWidth: "90vw", padding: 18, borderRadius: "var(--radius, 8px)", display: "flex", flexDirection: "column", gap: 12 }}
      >
        <div style={{ fontWeight: 600, letterSpacing: "0.02em" }}>SYNC SSH KEYS</div>
        <div className="micro" style={{ color: "var(--text-soft)", lineHeight: 1.5 }}>
          Your <code>rmux_*</code> keys are encrypted on this Mac and stored on the hub as ciphertext. Use the{" "}
          <b>same passphrase</b> on your other Mac to download them. The hub never sees your keys or passphrase.
        </div>

        {!hub && <div style={{ color: "var(--st-blocked, var(--accent))" }}>No rmux-web host found yet. Open a session on your hub, then try again.</div>}

        <label className="micro" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          Passphrase
          <input
            type="password"
            autoComplete="new-password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="a passphrase only you know"
            disabled={!hub}
            style={{ padding: "6px 8px", borderRadius: "var(--input-radius, var(--radius, 6px))", border: "var(--input-border-width, 1px) solid var(--input-border, var(--surface1))", background: "var(--input-bg, var(--surface0))", color: "var(--text)" }}
          />
        </label>

        {hub && (
          <div className="micro" style={{ color: "var(--text-faint)" }}>
            Hub: {hub.target.user ? `${hub.target.user}@${hub.target.host}` : hub.target.host}
          </div>
        )}

        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" className="chip" onClick={onClose}>
            Close
          </button>
          <button type="button" className="chip" disabled={!hub || !passphrase || !!busy} onClick={() => void run("down")}>
            {busy === "down" ? "Downloading…" : "Download to this Mac"}
          </button>
          <button
            type="button"
            className="chip"
            disabled={!hub || !passphrase || !!busy}
            onClick={() => void run("up")}
            style={{ background: "var(--accent)", color: "var(--on-accent, #fff)" }}
          >
            {busy === "up" ? "Uploading…" : "Upload my keys"}
          </button>
        </div>

        {ok && <div className="micro" style={{ color: "var(--st-done, var(--accent))", lineHeight: 1.5 }}>{ok}</div>}
        {err && <div className="micro" style={{ color: "var(--st-blocked, var(--accent))", lineHeight: 1.5 }}>{err}</div>}
      </div>
    </div>
  );
}
