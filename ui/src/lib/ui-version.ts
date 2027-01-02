/**
 * Which workbench UI this window shows: the current one, or the one being built
 * beside it in `ui/src/next/`.
 *
 * `?ui=next` / `?ui=current` decides for one tab and is never stored; otherwise
 * the saved value does; otherwise it is the current UI. Anything unrecognised
 * means the current UI, so a typo or a stale value can never select a preview.
 *
 * Nothing writes the saved value yet — its control arrives with the first
 * visible change in the new UI.
 */
export type UiVersion = "current" | "next";

export const UI_VERSION_KEY = "rmux.ui.version";

const parse = (value: string | null): UiVersion | null =>
  value === "current" || value === "next" ? value : null;

export function resolveUiVersion(search: string, saved: string | null): UiVersion {
  return parse(new URLSearchParams(search).get("ui")) ?? parse(saved) ?? "current";
}

export function uiVersion(): UiVersion {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(UI_VERSION_KEY);
  } catch {
    // Unreadable storage must not stop the app opening.
  }
  return resolveUiVersion(window.location.search, saved);
}

const SHOWN_KEY = "rmux.ui.shown";

/** The workbench says which UI it is, because Settings is a separate window and
 *  a few defaults differ between the two. */
export function publishShownUi(ui: UiVersion): void {
  try {
    localStorage.setItem(SHOWN_KEY, ui);
  } catch {
    // Settings then describes the current UI's defaults.
  }
}

export function lastShownUi(): UiVersion {
  try {
    return parse(localStorage.getItem(SHOWN_KEY)) ?? "current";
  } catch {
    return "current";
  }
}
