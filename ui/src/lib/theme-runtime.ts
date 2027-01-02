/**
 * The theme on screen: what it is, and how it reaches the document.
 *
 * `theme.ts` is pure — a model and a derivation. This is the side effect: it writes
 * the derived tokens onto the document and tells xterm and Monaco to re-read.
 * Which theme that is, and the files themes live in, is `themes.ts`.
 */
import { DEFAULT_THEME, deriveTokens, isLight, type Theme } from "./theme";
import { TERMINAL_COLOURS } from "./theme-file";

/**
 * Paint-cache only. Files cannot be read before the first paint, so the last theme
 * shown is applied at once and the file is read a beat later. Never the truth.
 */
const CACHE_KEY = "rmux.theme.cache";
/**
 * A same-document signal. `storage` fires only in *other* documents, so the
 * window that applied a theme still has to tell its own xterms and Monaco to
 * re-read — they cache the palette at construction and do not watch CSS.
 */
export const THEME_EVENT = "rmux-theme";

let current: Theme = DEFAULT_THEME;
/** What rmux.css sets for terminals, colours and font. It wins over every theme. */
let overrides: Record<string, string> = {};

/** The palette in effect right now — what xterm/Monaco read at construction. */
export function activeTheme(): Theme {
  return TERMINAL_COLOURS.reduce((t, c) => (overrides[c.variable] ? c.set(t, overrides[c.variable]!) : t), current);
}

/** Terminals cannot read CSS, so `user-css.ts` hands these over. */
export function overrideTerminal(next: Record<string, string>): void {
  if (JSON.stringify(next) === JSON.stringify(overrides)) return;
  overrides = next;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(THEME_EVENT));
}

/**
 * Write the derived tokens onto the document root and tell xterm/Monaco to
 * re-read. Every `var(--…)` in the app and in `signal-room.css` re-skins at once.
 */
export function applyTheme(t: Theme): void {
  current = t;
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  for (const [k, v] of Object.entries(deriveTokens(t))) root.style.setProperty(k, v);
  // Native form controls, scrollbars and the like follow the theme's side.
  const light = isLight(t);
  root.style.colorScheme = light ? "light" : "dark";
  root.dataset.appearance = light ? "light" : "dark";
  // SIGNAL ROOM's square corners are an identity, not a default: radius 0
  // re-imposes zero radius on everything (`signal-room.css`, `[data-square]`).
  root.dataset.square = (t.radius ?? 4) <= 0 ? "on" : "off";
  window.dispatchEvent(new Event(THEME_EVENT));
}

export function cacheTheme(t: Theme): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(t));
  } catch {
    // A full quota costs a flash on next launch, nothing worse.
  }
}

/** Before the first paint, so a launch shows the last theme with no flash. */
export function applyCachedThemeEarly(): void {
  let theme = DEFAULT_THEME;
  try {
    theme = { ...DEFAULT_THEME, ui: undefined, ...(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as Theme | null ?? DEFAULT_THEME) };
  } catch {
    // The default, then.
  }
  applyTheme(theme);
}
