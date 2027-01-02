// The app proper, loaded by `main.tsx` once the web shell has seeded storage.
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import "./styles/fonts.css";
import "./styles/signal-room.css";
import "./styles/layout.css";
import { App } from "./App";
import { Settings } from "./screens/Settings";
import { applyAppearance } from "./components/AppearancePanel";
import { initSettingsFile } from "./lib/settings-file";
import { startSizes } from "./lib/sizes";
import { initUserCss, paintUserCssEarly, repaintUserCss } from "./lib/user-css";
import { applyCachedThemeEarly } from "./lib/theme-runtime";
import { initThemes } from "./lib/themes";
import { bench, syncDebugLogging } from "./lib/debug-log";
import { syncMoshAutoInstall } from "./lib/mosh-install";
import { startServersSync } from "./lib/servers-sync";
import { lastShownUi, uiVersion } from "./lib/ui-version";

// Before the first paint: applying these in an effect would flash the defaults
// on every launch. The theme applies its localStorage paint-cache synchronously
// here; `initThemes` reads the theme files a beat later.
applyAppearance();
applyCachedThemeEarly();

/*
 * Swallow every file drop the app does not explicitly handle.
 *
 * `dragDropEnabled` is off in `tauri.conf.json` so the *webview* receives
 * drops — that is what makes dragging a screenshot onto the Claude pane work.
 * The cost is the browser's own default: a file dropped anywhere else navigates
 * the document to it, which in a single-window app means the entire workbench
 * is replaced by a picture of a cat and the only way back is a restart.
 *
 * Registered on `window`, which is the last thing an event reaches — so a pane
 * that wants the drop has already handled it by the time this runs, and
 * `preventDefault` twice is the same as once. Only the navigation is cancelled;
 * nothing else about the event changes.
 */
for (const type of ["dragover", "drop"] as const) {
  window.addEventListener(type, (event) => event.preventDefault());
}
/*
 * One bundle, two windows.
 *
 * Settings is a separate Tauri window that loads this same entry point, so the
 * window's own label decides what to render. The label string is the contract
 * with `src-tauri/src/settings_window.rs` — if the two ever disagree, the
 * settings window renders a second workbench, terminals and all.
 *
 * Read from the URL rather than the Tauri API because it must be known
 * synchronously, before the first render: awaiting it would flash the workbench
 * inside the settings window.
 */
const isSettingsWindow =
  new URLSearchParams(window.location.search).get("window") === "settings";

// The operator's own CSS goes last, so it overrides everything above. Never in
// Settings: a rule that hides the app must not hide the switch that undoes it.
if (!isSettingsWindow) {
  startSizes();
  paintUserCssEarly();
}
void initUserCss();
// After the modules above have read their settings: this brings them in line with
// settings.json, and keeps them there. Themes first: an older rmux's choice has to
// be in place before the file is written.
void initThemes().finally(() => initSettingsFile());

/*
 * Pause every infinite animation while the window is hidden. The design leans on
 * continuous motion (breathing meters, equalizers, scanlines) and without this
 * the compositor keeps rendering all of it behind other windows. The CSS side of
 * the switch lives in signal-room.css.
 */
const syncVisibility = () => {
  document.body.dataset.hidden = String(document.hidden);
  // Timestamp the transition in the benchmark log (workbench only): the gap in
  // metrics-poll lines between a `hidden` and the next `visible` is what proves
  // the visibility gate. A no-op unless debug logging is on.
  if (!isSettingsWindow) bench(`visibility state=${document.hidden ? "hidden" : "visible"}`);
};
document.addEventListener("visibilitychange", syncVisibility);
syncVisibility();

// Push the stored benchmark-logging preference to Rust once, so the Rust-side
// metrics instrumentation respects it even before the Settings window is opened.
if (!isSettingsWindow) syncDebugLogging();

// Same shape, and for the same reason: the gate lives in Rust because the work
// it gates is a background task, so the stored preference has to be pushed
// before the first host is probed. Workbench only — Settings holds no
// connections, and a transient window must not race the one that does.
if (!isSettingsWindow) syncMoshAutoInstall();

// Mirror the server list to `~/.rmux/servers.json` for the `rmux` CLI. The
// workbench owns the list; Settings would only write a stale copy of it.
if (!isSettingsWindow) startServersSync();

const render = (view: ReactNode) =>
  createRoot(document.getElementById("root")!).render(<StrictMode>{view}</StrictMode>);

if (isSettingsWindow && lastShownUi() === "next") {
  // Settings follows whichever UI is open.
  void import("./next/Settings").then(
    ({ NextSettings }) => {
      document.documentElement.dataset.ui = "next";
      render(<NextSettings />);
    },
    (e: unknown) => {
      console.error("rmux: the new Settings failed to load, showing the current one", e);
      render(<Settings />);
    },
  );
} else if (isSettingsWindow) {
  render(<Settings />);
} else if (uiVersion() === "next") {
  // Its own chunk, so neither its code nor its CSS loads for anyone else. If it
  // cannot load, the current UI opens rather than a blank window.
  void import("./next/App").then(
    ({ NextApp }) => {
      document.documentElement.dataset.ui = "next";
      repaintUserCss();
      render(<NextApp />);
    },
    (e: unknown) => {
      console.error("rmux: the new UI failed to load, showing the current one", e);
      render(<App />);
    },
  );
} else {
  render(<App />);
}
