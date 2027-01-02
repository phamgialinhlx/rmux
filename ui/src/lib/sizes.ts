/**
 * Sizes the operator can set, each one a CSS variable on `<html>`.
 *
 * The stylesheets carry the defaults — `var(--sidebar-row-height, 24px)` — so a
 * size nobody has touched is not written at all, and `rmux.css` can set the same
 * names and win. To make another size adjustable, give it a fallback there and a
 * line here; it is then in Settings, settings.json and the list in rmux.css.
 */
export type Size = {
  /** Its name in settings.json. */
  key: string;
  /** The CSS variable. */
  name: string;
  group: SizeGroup;
  label: string;
  hint: string;
  /** In px. */
  fallback: number;
  /** The default in the stylesheet, where it is not `fallback` px. */
  css?: string;
  min: number;
  max: number;
};
export type SizeGroup = "Title bar" | "Sidebar" | "Buttons" | "Text boxes" | "Tabs" | "Panes" | "Cards" | "Menus";

const CORNERS = { fallback: 4, css: "var(--radius)", min: 0, max: 24 };
/** The sidebar's are the new UI's; the current UI does not read those. */
export const SIZES: readonly Size[] = [
  // Below 28px the macOS window buttons no longer fit.
  { key: "titleBar.height", name: "--titlebar-height", group: "Title bar", label: "Height", hint: "The strip across the top of the window.", fallback: 34, min: 28, max: 64 },
  { key: "titleBar.textSize", name: "--titlebar-text-size", group: "Title bar", label: "Text size", hint: "The app's name, and the open session.", fallback: 9, min: 7, max: 24 },

  { key: "sidebar.rowHeight", name: "--sidebar-row-height", group: "Sidebar", label: "Row height", hint: "Each server, project and session.", fallback: 24, min: 18, max: 44 },
  { key: "sidebar.textSize", name: "--sidebar-text-size", group: "Sidebar", label: "Text size", hint: "Names. The smaller text beside them follows.", fallback: 12, min: 9, max: 20 },
  { key: "sidebar.indent", name: "--sidebar-indent", group: "Sidebar", label: "Session indent", hint: "How far sessions sit in from their project.", fallback: 20, min: 8, max: 48 },
  { key: "sidebar.serverGap", name: "--sidebar-server-gap", group: "Sidebar", label: "Space between servers", hint: "Empty space above each server after the first.", fallback: 0, min: 0, max: 32 },

  { key: "buttons.borderWidth", name: "--button-border-width", group: "Buttons", label: "Border", hint: "Thickness of the line around buttons.", fallback: 1, min: 0, max: 4 },
  { key: "buttons.radius", name: "--button-radius", group: "Buttons", label: "Corners", hint: "Roundness. Follows the theme until changed.", ...CORNERS },
  { key: "buttons.textSize", name: "--button-text-size", group: "Buttons", label: "Text size", hint: "Large buttons.", fallback: 11, min: 8, max: 20 },
  { key: "buttons.smallTextSize", name: "--small-button-text-size", group: "Buttons", label: "Small text size", hint: "The small buttons in bars and lists.", fallback: 9, min: 7, max: 18 },

  { key: "textBoxes.borderWidth", name: "--input-border-width", group: "Text boxes", label: "Border", hint: "Thickness of the line around boxes you type in.", fallback: 1, min: 0, max: 4 },
  { key: "textBoxes.radius", name: "--input-radius", group: "Text boxes", label: "Corners", hint: "Roundness. Follows the theme until changed.", ...CORNERS },

  { key: "tabs.barHeight", name: "--tabbar-height", group: "Tabs", label: "Bar height", hint: "The bar tabs sit in.", fallback: 30, min: 20, max: 60 },
  { key: "tabs.height", name: "--tab-height", group: "Tabs", label: "Tab height", hint: "Keep it below the bar's height.", fallback: 23, min: 16, max: 48 },
  { key: "tabs.radius", name: "--tab-radius", group: "Tabs", label: "Corners", hint: "Roundness. Follows the theme until changed.", ...CORNERS, css: "var(--radius, 4px)" },
  { key: "tabs.textSize", name: "--tab-text-size", group: "Tabs", label: "Text size", hint: "Names on tabs.", fallback: 12, min: 8, max: 20 },

  { key: "panes.borderWidth", name: "--pane-border-width", group: "Panes", label: "Border", hint: "Thickness of the line around each terminal and agent.", fallback: 1, min: 0, max: 6 },
  { key: "panes.radius", name: "--pane-radius", group: "Panes", label: "Corners", hint: "Roundness. Follows the theme until changed.", ...CORNERS },

  { key: "cards.borderWidth", name: "--card-border-width", group: "Cards", label: "Border", hint: "Thickness of the line around each instrument.", fallback: 1, min: 0, max: 4 },
  { key: "cards.radius", name: "--card-radius", group: "Cards", label: "Corners", hint: "Roundness. Follows the theme until changed.", ...CORNERS },

  { key: "menus.radius", name: "--menu-radius", group: "Menus", label: "Corners", hint: "Right-click menus. Follows the theme until changed.", ...CORNERS },
];

const KEY = "rmux.sizes";

/** Stored choices, with anything unknown, malformed or out of range dropped. */
export function resolveSizes(raw: string | null): Record<string, number> {
  const sizes: Record<string, number> = {};
  try {
    const stored = JSON.parse(raw ?? "{}") as Record<string, unknown> | null;
    for (const { name, min, max } of SIZES) {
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
  for (const { name } of SIZES) {
    if (name in sizes) document.documentElement.style.setProperty(name, `${sizes[name]}px`);
    else document.documentElement.style.removeProperty(name);
  }
  // A square theme squares everything, until a corner is asked for.
  document.documentElement.toggleAttribute("data-own-radius", Object.keys(sizes).some((name) => name.endsWith("-radius")));
}

/** Apply now, and whenever the Settings window changes one. */
export function startSizes(): void {
  apply();
  window.addEventListener("storage", apply);
}
