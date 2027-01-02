/**
 * A theme as a file: `~/.rmux/themes/<id>.css`.
 *
 * One `:root` block listing every colour. rmux reads the values rather than
 * applying the file as a stylesheet, because terminals and the code editor cannot
 * read CSS and the rest of the interface needs colours worked out from these (see
 * `deriveTokens`). Anything else belongs in `rmux.css`, and is reported.
 *
 * **The file name is the theme's name**, so copying a file is copying a theme.
 *
 * Pure, so `ui/theme-file-check.ts` runs it in Node.
 */
import { ANSI_KEYS, BUILT_INS, DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME, isLight, parseHex, slotVar, slots, type SlotKey, type Theme } from "./theme.ts";

const kebab = (key: string) => key.replace(/([A-Z])/g, "-$1").toLowerCase();

type Colour = { variable: string; label: string; get: (t: Theme) => string; set: (t: Theme, value: string) => Theme; /** Worked out from the others when left out. */ slot?: SlotKey };
const own = (key: Exclude<keyof Theme, "ui" | "appearance" | "radius" | "name">, variable: string, label: string): Colour => ({
  variable,
  label,
  get: (t) => t[key],
  set: (t, value) => ({ ...t, [key]: value }),
});
const slot = (key: SlotKey, label: string): Colour => ({
  variable: slotVar(key),
  label,
  slot: key,
  get: (t) => slots(t)[key],
  set: (t, value) => ({ ...t, ui: { ...t.ui, [key]: value } }),
});
const sentence = (key: string) => {
  const words = kebab(key).replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Every colour in a theme file, in file order. */
export const COLOURS: readonly { title: string; note: string; colours: readonly Colour[] }[] = [
  {
    title: "Main",
    note: "the window, and the two colours that ask for attention",
    colours: [own("background", "--app-bg", "Background"), own("accent", "--needs-you", "Needs you"), own("working", "--working", "Working")],
  },
  {
    title: "Terminal",
    note: "terminals, agents and the code editor",
    colours: [
      own("foreground", "--terminal-text", "Text"),
      own("boldText", "--terminal-bold", "Bold text"),
      own("selection", "--terminal-selection", "Selection"),
      own("cursor", "--terminal-cursor", "Cursor"),
      // Not the two whites: terminals draw those as Text and Bold text, so a line
      // for either would do nothing (`terminalTheme`).
      ...ANSI_KEYS.filter((key) => key !== "white" && key !== "brightWhite").map((key) => own(key, `--terminal-${kebab(key)}`, sentence(key))),
    ],
  },
  {
    title: "Interface",
    note: "sidebars, panels and menus",
    colours: [
      slot("text", "Text"),
      slot("subtext0", "Secondary text"),
      slot("overlay1", "Faint text"),
      slot("overlay0", "Unknown state"),
      slot("accent", "Accent"),
      slot("sidebarBg", "Sidebar"),
      slot("panelBg", "Panels"),
      slot("activeRowBg", "Active row"),
      slot("selectionBg", "Selected row"),
      slot("surfaceDim", "Dim surface"),
      slot("surface0", "Surface"),
      slot("surface1", "Raised surface"),
      slot("red", "Red"),
      slot("peach", "Peach"),
      slot("yellow", "Yellow"),
      slot("green", "Green"),
      slot("teal", "Teal"),
      slot("blue", "Blue"),
      slot("mauve", "Mauve"),
    ],
  },
];
const ALL = COLOURS.flatMap((g) => g.colours);
const RADIUS = "--radius";
const MAX_RADIUS = 24;
const SIDE = "color-scheme";
const KNOWN = new Set([...ALL.map((c) => c.variable), RADIUS, SIDE]);
/** The terminal's own, which `rmux.css` may set too. */
export const TERMINAL_COLOURS = COLOURS[1]!.colours;

/* ----------------------------------------------------------------- names */

export const fileOf = (id: string) => `themes/${id}.css`;
export const idOf = (file: string) => file.replace(/^themes\//, "").replace(/\.css$/, "");

/** "Rosé Pine Dawn" → "rose-pine-dawn". */
export const slug = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "theme";

const ORIGINALS = new Map(BUILT_INS.map((t) => [slug(t.name), t]));
export const ORIGINAL_IDS: readonly string[] = [...ORIGINALS.keys()];
/** The theme rmux ships under this name, whatever its file now holds. */
export const original = (id: string): Theme | undefined => ORIGINALS.get(id.toLowerCase());

/** The name to show: "my-theme" → "My Theme". */
export const labelOf = (id: string): string =>
  original(id)?.name ?? id.normalize("NFC").replace(/[-_]+/g, " ").trim().replace(/(^|\s)(\p{Ll})/gu, (_all, gap: string, first: string) => gap + first.toUpperCase());

/* --------------------------------------------------------------- writing */

/** The whole file. Colours the theme leaves to be worked out are commented out,
 *  with what they come to, ready to be set. */
export function writeTheme(theme: Theme, id: string): string {
  const line = (c: Colour) => {
    const text = `${c.variable}: ${c.get(theme).toLowerCase()};`;
    return c.slot && !theme.ui?.[c.slot] ? `  /* ${text} */` : `  ${text}`;
  };
  const out = [
    `/* ${labelOf(id)}, a theme for rmux. Change a colour, save, and rmux follows.`,
    `   Delete a line to get ${original(id) ? "its original" : "rmux's own"} colour back.`,
    "   To make a theme of your own, copy this file under another name. */",
    "",
    ":root {",
    `  ${SIDE}: ${isLight(theme) ? "light" : "dark"};`,
    `  ${RADIUS}: ${theme.radius ?? 4}px;`,
  ];
  for (const { title, note, colours } of COLOURS) {
    const worked = colours.some((c) => c.slot && !theme.ui?.[c.slot]);
    out.push("", `  /* ${title}: ${note}.${worked ? "\n     Those inside a comment are worked out from the ones above; uncomment one to set it." : ""} */`);
    out.push(...colours.map(line));
  }
  return `${out.join("\n")}\n}\n`;
}

/* --------------------------------------------------------------- reading */

export type ThemeProblem = { line: number; message: string };
type Declaration = { name: string; value: string; start: number; end: number; nameStart: number };

/** The declarations in `:root`, and what else is in the file. */
function scan(text: string): { declarations: Declaration[]; problems: ThemeProblem[]; close: number } {
  const lineAt = (i: number) => text.slice(0, i).split("\n").length;
  const problems: ThemeProblem[] = [];
  // Comments become spaces, so every position still points into `text`.
  const code = text.replace(/\/\*[\s\S]*?(\*\/|$)/g, (comment, end: string, at: number) => {
    if (!end) problems.push({ line: lineAt(at), message: "this comment is never closed" });
    return comment.replace(/[^\n]/g, " ");
  });
  const declarations: Declaration[] = [];
  let close = -1;
  const blocks = /([^{}]*)\{([^{}]*)(\}|$|(?=\{))/g;
  let rest = 0;
  for (let m = blocks.exec(code); m && m[0]; m = blocks.exec(code)) {
    rest = blocks.lastIndex;
    const selector = m[1]!.trim();
    const from = m.index + m[1]!.length + 1;
    if (selector !== ":root") {
      problems.push({ line: lineAt(m.index + m[1]!.search(/\S|$/)), message: `“${selector || "{"}” is not used here. Only :root is; other styles go in rmux.css` });
      continue;
    }
    if (m[3] !== "}") problems.push({ line: lineAt(from), message: "the closing } is missing" });
    close = from + m[2]!.length;
    let at = from;
    for (const part of m[2]!.split(";")) {
      const start = at + part.search(/\S|$/);
      at += part.length + 1;
      if (!part.trim()) continue;
      const colon = part.indexOf(":");
      if (colon < 0) {
        problems.push({ line: lineAt(start), message: `“${part.trim()}” is not a colour. Write it as --name: #rrggbb;` });
        continue;
      }
      const offset = at - part.length - 1;
      const raw = part.slice(colon + 1);
      const valueStart = offset + colon + 1 + raw.search(/\S|$/);
      const value = raw.trim();
      if (/\n\s*(--|color-scheme)/.test(value)) problems.push({ line: lineAt(valueStart), message: "a ; is missing at the end of the line" });
      declarations.push({ name: part.slice(0, colon).trim(), value, start: valueStart, end: valueStart + value.length, nameStart: start });
    }
  }
  const after = code.slice(rest);
  if (after.trim()) problems.push({ line: lineAt(rest + after.search(/\S/)), message: `“${after.trim().split("\n")[0]}” is outside :root { }` });
  if (close < 0 && problems.length === 0) problems.push({ line: 1, message: "there is no :root { } with colours in it" });
  return { declarations, problems, close };
}

/** What a file's missing colours come from: the theme rmux ships under that name,
 *  or the default one for its side. */
function base(id: string, light: boolean): Theme {
  const shipped = original(id);
  if (shipped) return shipped;
  const { ui: _ui, ...plain } = original(slug(light ? DEFAULT_LIGHT_THEME : DEFAULT_DARK_THEME))!;
  return plain;
}

/**
 * The theme in a file. Always a complete one: a colour that is missing is the
 * original's, and one with a mistake stays what it was in `last`, so a file being
 * typed in, or a broken one, never leaves the app without colours.
 */
export function readTheme(text: string, id: string, last?: Theme): { theme: Theme; problems: ThemeProblem[] } {
  const { declarations, problems } = scan(text);
  const lineAt = (i: number) => text.slice(0, i).split("\n").length;
  // As in CSS, the last one wins.
  const values = new Map(declarations.map((d) => [d.name, d]));
  const side = values.get(SIDE)?.value;
  const from = base(id, side === "light");
  let theme: Theme = { ...from, name: labelOf(id) };

  for (const d of values.values()) {
    if (!KNOWN.has(d.name)) problems.push({ line: lineAt(d.nameStart), message: `${d.name} is not part of a theme. Put it in rmux.css` });
  }
  if (side === "light" || side === "dark") theme.appearance = side;
  else if (side !== undefined) problems.push({ line: lineAt(values.get(SIDE)!.start), message: `${SIDE} is light or dark, not “${side}”` });
  const radius = values.get(RADIUS);
  if (radius) {
    const px = /^(\d+)(px)?$/.exec(radius.value);
    if (px && Number(px[1]) <= MAX_RADIUS) theme.radius = Number(px[1]);
    else problems.push({ line: lineAt(radius.start), message: `${RADIUS} is a size from 0px to ${MAX_RADIUS}px, not “${radius.value}”` });
  }
  for (const colour of ALL) {
    const d = values.get(colour.variable);
    if (!d) continue;
    const rgb = parseHex(d.value);
    if (rgb && d.value.startsWith("#")) {
      theme = colour.set(theme, `#${[rgb.r, rgb.g, rgb.b].map((n) => n.toString(16).padStart(2, "0")).join("")}`);
      continue;
    }
    problems.push({ line: lineAt(d.start), message: `${colour.variable} needs a colour like #1e1e2e, not “${d.value.split("\n")[0]}”` });
    if (last && (!colour.slot || last.ui?.[colour.slot])) theme = colour.set(theme, colour.get(last));
  }
  return { theme, problems: problems.sort((a, b) => a.line - b.line) };
}

/** Where a colour is in the file, to select it. */
export function findColour(text: string, variable: string): { start: number; end: number } | null {
  const d = scan(text).declarations.findLast((x) => x.name === variable);
  return d ? { start: d.nameStart, end: d.end } : null;
}

/** Set colours, leaving everything else in the file as it is. */
export function editTheme(text: string, values: Record<string, string>): string {
  let out = text;
  for (const [variable, value] of Object.entries(values)) {
    const { declarations, close } = scan(out);
    const d = declarations.findLast((x) => x.name === variable);
    // The line `writeTheme` leaves for a colour that was not set.
    const waiting = new RegExp(`/\\*\\s*${variable}:[^*]*\\*/`).exec(out);
    if (d) out = out.slice(0, d.start) + value + out.slice(d.end);
    else if (waiting) out = `${out.slice(0, waiting.index)}${variable}: ${value};${out.slice(waiting.index + waiting[0].length)}`;
    else if (close >= 0) {
      // A last line with no ; would swallow this one.
      const before = out.slice(0, close).trimEnd();
      const open = !/[;{]$|\*\/$/.test(before);
      out = `${before}${open ? ";" : ""}\n  ${variable}: ${value};\n${out.slice(close).trimStart()}`;
    } else out = `${out.trimEnd()}\n\n:root {\n  ${variable}: ${value};\n}\n`.trimStart();
  }
  return out;
}

/** What changed between two themes, as `editTheme` takes it. */
export function themeChanges(before: Theme, after: Theme): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const c of ALL) {
    const now = c.slot ? after.ui?.[c.slot] : c.get(after);
    const was = c.slot ? before.ui?.[c.slot] : c.get(before);
    if (now && now.toLowerCase() !== was?.toLowerCase()) changes[c.variable] = now;
  }
  return changes;
}
