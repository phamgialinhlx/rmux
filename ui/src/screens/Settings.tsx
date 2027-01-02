import { useState } from "react";

import { TitleBar, TITLE_BAR_HEIGHT } from "../components/TitleBar";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { ClaudeAccountPanel } from "../components/ClaudeAccountPanel";
import { ModelProfilesPanel } from "../components/ModelProfilesPanel";
import { DiagnosticsPanel } from "../components/DiagnosticsPanel";
import { UpdatesPanel } from "../components/UpdateStrip";
import { RedstonePanel } from "../components/RedstonePanel";
import { openConfigFile, useSettingsFile } from "../lib/settings-file";
import { AppearanceSection } from "../components/AppearanceSection";
import { NotificationsPanel } from "../components/NotificationsPanel";
import { FeaturesPanel } from "../components/FeaturesPanel";
import { EditorPanel } from "../components/EditorPanel";
import { ConnectionsPanel } from "../components/ConnectionsPanel";
import { CommandLinePanel } from "../components/CommandLinePanel";
import { ShortcutSettings } from "../components/ShortcutSettings";

/**
 * Settings, in its own window.
 *
 * **Claude** is the credential sessions actually run with. **Redstone** lets its
 * agent drive a server's sessions. The rest configures the app itself.
 */

type Section =
  | "claude"
  | "models"
  | "redstone"
  | "notifications"
  | "editor"
  | "features"
  | "connections"
  | "cli"
  | "shortcuts"
  | "appearance"
  | "diagnostics"
  | "updates";

const SECTIONS: { id: Section; label: string; blurb: string }[] = [
  { id: "claude", label: "CLAUDE", blurb: "The account your sessions run as" },
  { id: "models", label: "MODELS", blurb: "Run against Kimi, GLM or a gateway" },
  { id: "redstone", label: "REDSTONE", blurb: "Let its agent drive a server's sessions" },
  { id: "notifications", label: "NOTIFICATIONS", blurb: "When a session wants you" },
  { id: "editor", label: "EDITOR", blurb: "Whether edits save themselves" },
  { id: "features", label: "FEATURES", blurb: "Optional parts, and the bottom bar" },
  { id: "connections", label: "CONNECTIONS", blurb: "What rmux may change on a host" },
  { id: "cli", label: "COMMAND LINE", blurb: "Use rmux from any terminal" },
  { id: "shortcuts", label: "SHORTCUTS", blurb: "Move around without the mouse" },
  { id: "appearance", label: "APPEARANCE", blurb: "Theme, and your own CSS" },
  { id: "diagnostics", label: "DIAGNOSTICS", blurb: "Export the log when something breaks" },
  { id: "updates", label: "UPDATES", blurb: "This version, and getting the next one" },
];

export function Settings() {
  const [section, setSection] = useState<Section>("claude");
  const file = useSettingsFile();

  // The auto-bridge engine deliberately does NOT run in this window. Settings is
  // a transient webview; its sweep fires multi-second SSH-backed commands, and a
  // window closed mid-command leaves the IPC response finishing on a WKURLScheme
  // task WebKit has already stopped — which aborts the whole app (a real crash we
  // hit). The engine runs only in the persistent workbench window; this window
  // *displays* the status it publishes to `localStorage`, and toggling the switch
  // here signals the workbench to sweep (see `redstone-auto-bridge.ts`). No long
  // command is ever issued from here.

  return (
    // `h-full w-full`, not `h-screen w-screen`. Viewport units resolve against
    // the real viewport and are *not* scaled by `zoom`, so under any interface
    // scale above 100% a `100vh` box renders that much taller than the window it
    // is in and the sheet overflows its own frame. `#root` is already exactly
    // the window (see `signal-room.css`), so filling the parent is both correct
    // and scale-proof.
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* The same backdrop the workbench paints. `body` is transparent by
          design — the native window is translucent and this layer is what makes
          it read as glass — so a screen that omits it is genuinely see-through,
          and whatever window sits behind shows through the content. */}
      <div className="atmosphere" />
      <TitleBar />

      <div className="flex min-h-0 flex-1" style={{ paddingTop: TITLE_BAR_HEIGHT }}>
        <nav
          className="flex w-[190px] shrink-0 flex-col gap-1 border-r p-3"
          style={{ borderColor: "var(--border)" }}
        >
          <span className="kicker mb-2">SETTINGS</span>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSection(s.id)}
              className="flex flex-col gap-[2px] px-2 py-[6px] text-left"
              style={{
                background: section === s.id ? "color-mix(in srgb, var(--text) 6%, transparent)" : "transparent",
                borderLeft:
                  section === s.id ? "2px solid var(--accent)" : "2px solid transparent",
              }}
            >
              <span
                className="micro"
                style={{ color: section === s.id ? "var(--text)" : "var(--text-soft)" }}
              >
                {s.label}
              </span>
              <span className="data text-[9.5px] leading-tight" style={{ color: "var(--text-faint)" }}>
                {s.blurb}
              </span>
            </button>
          ))}
          {file.path && <SettingsFileLink problem={file.error ?? (file.broken ? `Line ${file.problems[0]?.line}: ${file.problems[0]?.message}` : null)} />}
        </nav>

        {/*
          Bottom padding belongs to the panel, not to the scroller.

          Appearance ends in a `sticky bottom-0` Apply bar, and a sticky box is
          clamped to its containing block — which ends at this element's
          *content* edge. With `p-6` here that edge sat 24px above the
          scrollport, so the bar pinned 24px short and a strip of the page kept
          scrolling underneath it: a footer that read as a card floating over the
          content. Measured at bar bottom 963 against scrollport 987, and only
          removing this padding closed it — padding on the panel itself does
          nothing, because the clamp is to the content box.

          Every other panel gets the same 24px back via `pb-6` below, so nothing
          else moves.
        */}
        <main className="min-h-0 flex-1 overflow-y-auto px-6 pt-6">
          {/* Appearance owns its own bottom edge — its sticky Apply bar must be
              able to reach the scrollport. Everything else gets the 24px back. */}
          {/* Most panels read their setting once, so they are remounted when
              settings.json is edited. Appearance follows it by itself, and holds
              edits that have not been applied. */}
          <div key={section === "appearance" ? "appearance" : file.revision} className={section === "appearance" ? undefined : "pb-6"}>
          {/* Each section is boundaried on its own: a failure reading the Claude
              credential must not take the lock controls down with it. */}
          {section === "claude" && (
            <ErrorBoundary label="Claude account">
              <ClaudeAccountPanel />
            </ErrorBoundary>
          )}
          {section === "models" && (
            <ErrorBoundary label="Model profiles">
              <ModelProfilesPanel />
            </ErrorBoundary>
          )}
          {section === "notifications" && (
            <ErrorBoundary label="Notifications">
              <NotificationsPanel />
            </ErrorBoundary>
          )}
          {section === "editor" && (
            <ErrorBoundary label="Editor">
              <EditorPanel />
            </ErrorBoundary>
          )}
          {section === "features" && (
            <ErrorBoundary label="Features">
              <FeaturesPanel />
            </ErrorBoundary>
          )}
          {section === "connections" && (
            <ErrorBoundary label="Connections">
              <ConnectionsPanel />
            </ErrorBoundary>
          )}
          {section === "cli" && (
            <ErrorBoundary label="Command line">
              <CommandLinePanel />
            </ErrorBoundary>
          )}

          {section === "shortcuts" && (
            <ErrorBoundary label="Shortcuts">
              <ShortcutSettings />
            </ErrorBoundary>
          )}
          {section === "appearance" && (
            <ErrorBoundary label="Appearance">
              <AppearanceSection />
            </ErrorBoundary>
          )}
          {section === "updates" && (
            <ErrorBoundary label="Updates">
              <UpdatesPanel />
            </ErrorBoundary>
          )}
          {section === "diagnostics" && (
            <ErrorBoundary label="Diagnostics">
              <DiagnosticsPanel />
            </ErrorBoundary>
          )}
          {section === "redstone" && (
            <ErrorBoundary label="Redstone bridge">
              <RedstonePanel />
            </ErrorBoundary>
          )}
          </div>
        </main>
      </div>
    </div>
  );
}

/** Everything here is also in `settings.json`, kept the same both ways. */
function SettingsFileLink({ problem }: { problem: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  const message = failed ?? problem;
  return (
    <div className="mt-auto flex flex-col gap-1 px-2 pt-3">
      <button
        type="button"
        className="chip"
        onClick={() => void openConfigFile("settings.json").then(() => setFailed(null), (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)))}
      >
        OPEN SETTINGS.JSON
      </button>
      {message && (
        <span role="alert" className="data text-[9.5px] leading-tight" style={{ color: "rgb(var(--primary))" }}>
          {message}
        </span>
      )}
    </div>
  );
}
