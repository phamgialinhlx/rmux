/**
 * What a new `rmux.css` holds: every variable there is, with its default.
 *
 * **Commented out**, because a line that is on wins over the theme and the sliders
 * in Settings: a file with them all on would stop both from doing anything.
 *
 * Pure, so `ui/user-css-check.ts` runs it in Node.
 */
import { SIZES, type SizeGroup } from "./sizes.ts";
import { DEFAULT_THEME, deriveTokens } from "./theme.ts";
import { TERMINAL_COLOURS } from "./theme-file.ts";

const tokens = deriveTokens(DEFAULT_THEME);
type Line = [variable: string, value: string, what: string];
const colour = (variable: string, what: string): Line => [variable, tokens[variable]!, what];

const sizes = (group: SizeGroup) => SIZES.filter((s) => s.group === group).map((s): Line => [s.name, s.css ?? `${s.fallback}px`, `${s.label}. ${s.hint}`]);

export const VARIABLES: readonly { title: string; lines: readonly Line[] }[] = [
  {
    title: "Title bar (its text is titleBar.text in settings.json)",
    lines: [
      ...sizes("Title bar"),
      ["--titlebar-bg", "color-mix(in srgb, var(--ansi-black) var(--panel-tint, 38%), transparent)", "Background"],
      ["--titlebar-text", "var(--text-faint)", "Text colour"],
      ["--titlebar-font", "var(--font-mono)", "Font"],
      ["--titlebar-text-weight", "400", "Boldness, 100 to 900"],
      ["--titlebar-text-spacing", "0.18em", "Space between letters"],
    ],
  },
  {
    title: "Sidebar (new UI)",
    lines: [
      ...sizes("Sidebar"),
      ["--sidebar-hover-bg", "color-mix(in srgb, var(--text) 6%, transparent)", "Row under the pointer"],
      ["--sidebar-active-bg", "color-mix(in srgb, var(--accent, var(--text)) 20%, transparent)", "Session in use"],
      ["--sidebar-server-bg", "color-mix(in srgb, var(--text) 5%, transparent)", "Server rows"],
    ],
  },
  {
    title: "Buttons",
    lines: [
      ...sizes("Buttons"),
      ["--button-border", "var(--border-strong)", "Border colour"],
      ["--button-bg", "transparent", "Background"],
      ["--button-text", "var(--text)", "Text colour"],
      ["--button-hover-bg", "var(--hover)", "Background under the pointer"],
      ["--button-hover-border", "var(--text-faint)", "Border under the pointer"],
      ["--button-padding", "8px 16px", "Space inside, top and sides"],
      ["--small-button-padding", "2px 6px", "The same, for small buttons"],
      ["--button-case", "uppercase", "uppercase, none or capitalize"],
      ["--button-text-spacing", "0.2em", "Space between letters"],
      ["--main-button-bg", "var(--text)", "The main button of a dialog"],
      ["--main-button-text", "var(--app-bg)", "Its text"],
    ],
  },
  {
    title: "Text boxes",
    lines: [
      ...sizes("Text boxes"),
      ["--input-border", "var(--border)", "Border colour"],
      ["--input-bg", "var(--well)", "Background"],
      ["--input-padding", "9px 12px", "Space inside, top and sides"],
    ],
  },
  {
    title: "Tabs",
    lines: [
      ...sizes("Tabs"),
      ["--tabbar-bg", "var(--panel-bg, transparent)", "The bar's background"],
      ["--tab-gap", "2px", "Space between tabs"],
      ["--tab-padding", "0 11px", "Space inside, top and sides"],
      ["--tab-bg", "var(--surface0, var(--hover))", "Background"],
      ["--tab-text", "var(--overlay1, var(--text-soft))", "Text colour"],
      ["--tab-active-bg", "var(--accent, rgb(var(--primary)))", "Open tab: background"],
      ["--tab-active-text", "var(--accent-text, var(--app-bg, #11111b))", "Open tab: text"],
    ],
  },
  {
    title: "Panes: terminals, agents and files",
    lines: [
      ...sizes("Panes"),
      ["--pane-border", "var(--border)", "Border colour"],
      ["--pane-active-border", "var(--accent, rgb(var(--primary)))", "Border of the one in use"],
      ["--pane-header-bg", "transparent", "The bar with its name"],
      ["--pane-header-padding", "4px 12px", "Space inside that bar"],
    ],
  },
  {
    title: "Cards: instruments and boxes inside pages",
    lines: [
      ...sizes("Cards"),
      ["--card-border", "var(--border)", "Border colour"],
      ["--card-bg", "color-mix(in srgb, var(--app-elev) 62%, transparent)", "Background"],
    ],
  },
  {
    title: "Bottom bar",
    lines: [
      ["--bottombar-bg", "color-mix(in srgb, var(--ansi-black) var(--panel-tint, 38%), transparent)", "Background"],
      ["--bottombar-border", "var(--border)", "Line above it"],
      ["--bottombar-padding", "4px 12px", "Space inside, top and sides"],
    ],
  },
  {
    title: "Menus and dialogs",
    lines: [
      ...sizes("Menus"),
      ["--menu-bg", "color-mix(in srgb, var(--app-panel) 92%, transparent)", "Menu background"],
      ["--menu-border", "var(--border-strong)", "Menu border colour"],
      ["--dialog-radius", "calc(var(--radius) * 1.5)", "Dialog corners"],
      ["--dialog-bg", "color-mix(in srgb, var(--app-panel) var(--glass-pct), transparent)", "Dialog background"],
      ["--dialog-border", "var(--border)", "Dialog border colour"],
    ],
  },
  {
    title: "Fonts, corners and scrollbars, everywhere",
    lines: [
      ["--font-display", '"SFU Futura", sans-serif', "Labels, headings and menus"],
      ["--font-mono", '"IBM Plex Mono", monospace', "Code, terminals and numbers"],
      colour("--radius", "Corner roundness of everything without its own"),
      ["--scrollbar-width", "7px", "Scrollbar thickness"],
    ],
  },
  {
    title: "Text",
    lines: [
      colour("--text", "Main text"),
      colour("--text-soft", "Secondary text"),
      colour("--text-faint", "Faint text"),
      colour("--accent", "Selection and highlights"),
      colour("--on-accent", "Text on the accent colour"),
    ],
  },
  {
    title: "Backgrounds and lines",
    lines: [
      colour("--app-bg", "Window"),
      colour("--sidebar-bg", "Sidebar"),
      colour("--panel-bg", "Panels"),
      colour("--active-row-bg", "Active row"),
      colour("--selection-bg", "Selected row"),
      colour("--surface0", "Raised surface"),
      colour("--surface1", "Raised surface, one step up"),
      colour("--well", "Inputs and code blocks"),
      colour("--hover", "Under the pointer"),
      colour("--border", "Lines"),
      colour("--border-strong", "Stronger lines"),
      colour("--scroll-thumb", "Scrollbar"),
    ],
  },
  {
    title: "Session states",
    lines: [
      colour("--st-working", "Working"),
      colour("--st-blocked", "Needs you"),
      colour("--st-done", "Done"),
      colour("--st-idle", "Idle"),
      colour("--st-unknown", "No status yet"),
    ],
  },
  {
    title: "Terminals and the code editor (only #rrggbb works here)",
    lines: TERMINAL_COLOURS.map((c): Line => [c.variable, c.get(DEFAULT_THEME), c.label]),
  },
];

export const STARTER = [
  "/* Your own styles, over every theme. Saved changes show at once.",
  "",
  "   Everything you can set is listed here with its default. To change one, remove",
  "   the comment marks around it and edit the value. Lines left as comments follow",
  `   your theme and Settings. The colours shown are ${DEFAULT_THEME.name}'s. */`,
  "",
  ":root {",
  VARIABLES.map(({ title, lines }) => {
    const width = Math.max(...lines.map(([name, value]) => name.length + value.length));
    return [`  /* ── ${title} ── */`, ...lines.map(([name, value, what]) => `  /* ${name}: ${value}; */${" ".repeat(width - name.length - value.length + 2)}/* ${what.replace(/\.$/, "")} */`)].join("\n");
  }).join("\n\n"),
  "}",
  "",
  "/* Your own rules can go below. */",
  "",
].join("\n");
