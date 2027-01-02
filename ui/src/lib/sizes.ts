/**
 * Sizes the operator can set, each one a CSS variable on `<html>`.
 *
 * The stylesheets carry the defaults — `var(--sidebar-row-height, 24px)` — so a
 * size nobody has touched is not written at all, and `rmux.css` can set the same
 * names and win. To make another size adjustable, give it a fallback there and a
 * line here; `docs/customizing.md` lists them for people.
 */
export type Size = { /** Its name in settings.json. */ key: string; /** The CSS variable. */ name: string; label: string; hint: string; fallback: number; min: number; max: number };

/** All in px. These are the new UI's; the current UI does not read them. */
export const SIDEBAR_SIZES: readonly Size[] = [
  { key: "sidebar.rowHeight", name: "--sidebar-row-height", label: "Row height", hint: "Each server, project and session.", fallback: 24, min: 18, max: 44 },
  { key: "sidebar.textSize", name: "--sidebar-text-size", label: "Text size", hint: "Names. The smaller text beside them follows.", fallback: 12, min: 9, max: 20 },
  { key: "sidebar.indent", name: "--sidebar-indent", label: "Session indent", hint: "How far sessions sit in from their project.", fallback: 20, min: 8, max: 48 },
  { key: "sidebar.serverGap", name: "--sidebar-server-gap", label: "Space between servers", hint: "Empty space above each server after the first.", fallback: 0, min: 0, max: 32 },
];

const KEY = "rmux.sizes";

/** Stored choices, with anything unknown, malformed or out of range dropped. */
export function resolveSizes(raw: string | null): Record<string, number> {
  const sizes: Record<string, number> = {};
  try {
    const stored = JSON.parse(raw ?? "{}") as Record<string, unknown> | null;
    for (const { name, min, max } of SIDEBAR_SIZES) {
      const value = stored?.[name];
      if (typeof value === "number" && value >= min && value <= max) sizes[name] = value;
    }
  } catch {
    // Unreadable: the defaults.
  }
  return sizes;
}

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function apply(): void {
  const sizes = resolveSizes(read());
  for (const { name } of SIDEBAR_SIZES) {
    if (name in sizes) document.documentElement.style.setProperty(name, `${sizes[name]}px`);
    else document.documentElement.style.removeProperty(name);
  }
}

/** Apply now, and whenever the Settings window changes one. */
export function startSizes(): void {
  apply();
  window.addEventListener("storage", apply);
}
