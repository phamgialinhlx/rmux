/**
 * Every setting in `~/.rmux/settings.json`: its name there, what it accepts, its
 * default, and where the app keeps it.
 *
 * The app still reads each setting from localStorage, synchronously, exactly as
 * it did before there was a file; `settings-file.ts` keeps the two the same. So
 * adding a setting to the file is one entry here, and no reader changes.
 *
 * What is *not* here: things that are not preferences (open sessions, panel
 * widths, what has been seen), anything that grants access (the phone and web
 * sync switches, Redstone), and colours, which live in `themes/*.css`.
 */
import { INSTRUMENTS, INSTRUMENT_NAMES, INSTRUMENTS_ENABLED_KEY, INSTRUMENTS_KNOWN_KEY, INSTRUMENTS_ORDER_KEY } from "./instruments.ts";
import { DEFAULTS as SHORTCUTS, normalise } from "./shortcuts.ts";
import { SIZES } from "./sizes.ts";

export type SettingType =
  | { kind: "switch" }
  | { kind: "number"; min: number; max: number; unit: string }
  | { kind: "choice"; options: readonly { value: unknown; label: string }[] }
  | { kind: "text"; max: number }
  /** `#rrggbb`. */
  | { kind: "colour" }
  /** Any of these, in any order. */
  | { kind: "set"; options: readonly { value: string; label: string }[] }
  /** Edited by a panel of its own, or only in the file. */
  | { kind: "other"; expects: string; accepts: (value: unknown) => boolean };

export type SettingPage = "general" | "layout" | "editor" | "notifications" | "shortcuts" | "theme" | "connections" | "updates" | "diagnostics";

export type Setting = {
  key: string;
  page: SettingPage;
  /** Heading inside the page. */
  group?: string;
  label: string;
  hint: string;
  /** The switch it depends on. Settings leaves it out while that is off. */
  needs?: string;
  type: SettingType;
  fallback: unknown;
  /** The localStorage key it lives under; several settings may share one. */
  storage: string;
  /** Stored text → value. Never throws; anything unreadable is the default. */
  get: (raw: string | null) => unknown;
  /** The text to store for `value`, given what is stored now. `null` removes it. */
  set: (raw: string | null, value: unknown) => string | null;
};

const SWITCH: SettingType = { kind: "switch" };

const json = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
};
const object = (raw: string | null): Record<string, unknown> => {
  const value = json(raw);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};

/** A switch stored as one of two words. Anything else is the default. */
const words = (storage: string, on: string, off: string, fallback = true): Pick<Setting, "storage" | "get" | "set" | "fallback" | "type"> => ({
  storage,
  type: SWITCH,
  fallback,
  get: (raw) => (raw === on ? true : raw === off ? false : fallback),
  set: (_raw, value) => (value ? on : off),
});

/** One field of a JSON object stored under a single key. */
const field = (storage: string, name: string, type: SettingType, fallback: unknown): Pick<Setting, "storage" | "get" | "set" | "fallback" | "type"> => ({
  storage,
  type,
  fallback,
  get: (raw) => {
    const value = object(raw)[name];
    return value !== undefined && accepts(type, value) ? value : fallback;
  },
  set: (raw, value) => JSON.stringify({ ...object(raw), [name]: value }),
});

const choice = (...options: [value: unknown, label: string][]): SettingType => ({
  kind: "choice",
  options: options.map(([value, label]) => ({ value, label })),
});
const percent = (min: number, max: number): SettingType => ({ kind: "number", min, max, unit: "%" });
const text = (expects: string, accepts: (value: string) => boolean = (v) => v.length > 0): SettingType => ({
  kind: "other",
  expects,
  accepts: (v) => typeof v === "string" && accepts(v),
});

const LOOK = "rmux.appearance";
const THEME = "rmux.theme";
const THEME_NAME = text('a theme\'s file name, like "nord"');
const background = field(LOOK, "background", choice(["theme", "Theme"], ["color", "Colour"], ["image", "Picture"], ["desktop", "Desktop"]), "theme");

const bar = (name: string): Pick<Setting, "storage" | "get" | "set" | "fallback" | "type"> => field("rmux.bottomBar", name, SWITCH, true);
const AUTO = choice(["auto", "Auto"], [true, "Show"], [false, "Hide"]);

const isIdList = (v: unknown): boolean => Array.isArray(v) && v.every((id) => (INSTRUMENTS as readonly unknown[]).includes(id));
const ids = (raw: string | null): string[] | null => {
  const value = json(raw);
  return Array.isArray(value) ? value.filter((id): id is string => (INSTRUMENTS as readonly unknown[]).includes(id)) : null;
};

export const SETTINGS: readonly Setting[] = [
  // ── General ──
  { key: "progress.enabled", page: "general", group: "Progress", label: "Track my progress", hint: "Counts tasks, focus time, prompts and commands on this machine, for the Progress page and the TODAY panel. Off records nothing and keeps what is there.", ...words("rmux.progress", "1", "0") },
  {
    key: "progress.showInBottomBar", needs: "progress.enabled", page: "general", group: "Progress", label: "Button in the bottom bar", hint: "Auto shows it in the current UI and hides it in the new one, where the TODAY panel opens Progress.",
    ...field("rmux.bottomBar", "progress", AUTO, "auto"),
    set: (raw, value) => {
      const { progress: _old, ...rest } = object(raw);
      return JSON.stringify(value === "auto" ? rest : { ...rest, progress: value });
    },
  },
  { key: "handsFree.enabled", page: "general", group: "Hands-free", label: "Move the cursor to the session that needs me", hint: "When a session on screen finishes or asks something, typing goes to it. Waits while you are typing.", ...words("rmux.handsFree", "1", "0", false), set: (_raw, value) => (value ? "1" : null) },
  { key: "handsFree.showInBottomBar", page: "general", group: "Hands-free", label: "Button in the bottom bar", hint: "When hidden, it still appears briefly each time it moves the cursor.", ...bar("handsFree") },
  { key: "savedLayouts.showInBottomBar", page: "general", group: "Saved layouts", label: "Button in the bottom bar", hint: "Hiding it keeps the layouts you saved.", ...bar("layouts") },

  // ── Layout ──
  {
    key: "titleBar.text", page: "layout", group: "Title bar", label: "Name", hint: "Shown at the top left of every window. Leave it empty to show nothing.",
    type: { kind: "text", max: 60 },
    fallback: "RMUX",
    storage: "rmux.titleBar.text",
    get: (raw) => raw?.slice(0, 60) ?? "RMUX",
    set: (_raw, value) => (value === "RMUX" ? null : String(value)),
  },
  ...SIZES.map(
    (size): Setting => ({
      key: size.key,
      page: "layout",
      group: size.group,
      label: size.label,
      hint: size.hint,
      ...field("rmux.sizes", size.name, { kind: "number", min: size.min, max: size.max, unit: "px" }, size.fallback),
      // The default is left out, so the stylesheet's own value stays in charge.
      set: (raw, value) => {
        const { [size.name]: _old, ...rest } = object(raw);
        return JSON.stringify(value === size.fallback ? rest : { ...rest, [size.name]: value });
      },
    }),
  ),

  // ── Instruments ──
  {
    key: "instruments.shown", page: "general", group: "Instruments", label: "Shown in the right sidebar", hint: "One left out does not run at all.",
    type: { kind: "set", options: INSTRUMENTS.map((value) => ({ value, label: INSTRUMENT_NAMES[value] })) },
    fallback: [...INSTRUMENTS],
    storage: INSTRUMENTS_ENABLED_KEY,
    get: (raw) => ids(raw) ?? [...INSTRUMENTS],
    set: (_raw, value) => JSON.stringify(value),
  },
  {
    key: "instruments.order", page: "general", group: "Instruments", label: "Instrument order", hint: "Top to bottom; also set by dragging them in the sidebar. Any left out come last.",
    type: { kind: "other", expects: "a list of instrument names", accepts: isIdList },
    fallback: [...INSTRUMENTS],
    storage: INSTRUMENTS_ORDER_KEY,
    get: (raw) => ids(raw) ?? [...INSTRUMENTS],
    set: (_raw, value) => JSON.stringify(value),
  },

  // ── Editor ──
  { key: "editor.autosave", page: "editor", label: "Save files automatically", hint: "Writes the file 1.2 seconds after you stop typing. Off leaves it to ⌘S; tabs with unsaved changes show a dot.", ...words("rmux.editor.autosave", "1", "0") },

  // ── Notifications ──
  { key: "notifications.quietWhileWatching", page: "notifications", label: "Stay quiet for the session I am watching", hint: "No notification for the session already on screen.", ...words("rmux.notify.quietWatched", "1", "0", false) },
  { key: "notifications.alert", page: "notifications", label: "Alert in the app too", hint: "For a session you are not watching that stops to ask something. Stays until you deal with it.", ...words("rmux.notify.alert", "1", "0") },
  { key: "notifications.sound", needs: "notifications.alert", page: "notifications", label: "Play a sound with the alert", hint: "Once, when the alert appears.", ...words("rmux.notify.sound", "1", "0") },

  // ── Appearance ──
  { key: "theme.followSystem", page: "theme", label: "Match the system", hint: "One theme for light and one for dark, switching with your computer.", ...field(THEME, "followSystem", SWITCH, false) },
  { key: "theme.name", page: "theme", group: "Theme", label: "Theme", hint: 'The name of a file in the themes folder, such as "nord". Used when not matching the system.', ...field(THEME, "name", THEME_NAME, "catppuccin-mocha") },
  { key: "theme.light", page: "theme", group: "Theme", label: "Light theme", hint: "Used when matching the system.", ...field(THEME, "light", THEME_NAME, "catppuccin-latte") },
  { key: "theme.dark", page: "theme", group: "Theme", label: "Dark theme", hint: "Used when matching the system.", ...field(THEME, "dark", THEME_NAME, "catppuccin-mocha") },
  { key: "appearance.uiFont", page: "theme", group: "Fonts", label: "Interface font", hint: "Labels, headings and menus.", ...field(LOOK, "uiFont", choice(["sfu-futura", "SFU Futura"], ["inter", "Inter"], ["ibm-plex-sans", "IBM Plex Sans"], ["system-ui", "System"]), "sfu-futura") },
  { key: "appearance.monoFont", page: "theme", group: "Fonts", label: "Monospace font", hint: "Terminals, agents, the code editor and numbers.", ...field(LOOK, "monoFont", choice(["ibm-plex-mono", "IBM Plex Mono"], ["jetbrains-mono", "JetBrains Mono"], ["cascadia-code", "Cascadia Code"], ["fira-code", "Fira Code"], ["lilex", "Lilex"], ["system-mono", "System"]), "ibm-plex-mono") },
  { key: "appearance.textSize", page: "theme", group: "Fonts", label: "Text size", hint: "All interface text. Terminals keep their size.", ...field(LOOK, "fontScale", percent(80, 180), 100) },
  { key: "appearance.agentIndicators", page: "theme", group: "Sessions", label: "Session state marks", hint: "Coloured dots, or symbols that read without colour.", ...field(LOOK, "agentIndicators", choice(["dots", "Dots"], ["symbols", "Symbols"]), "dots") },
  {
    key: "appearance.background", page: "theme", group: "Background", label: "Behind the window", hint: "Theme uses the theme's own background. Desktop shows your wallpaper through.",
    ...background,
    // The untouched default of older versions; `AppearancePanel`'s `load` reads it the same way.
    get: (raw) => (object(raw).background === "color" && String(object(raw).backgroundColor).toLowerCase() === "#0b0b0d" ? "theme" : background.get(raw)),
  },
  { key: "appearance.backgroundColor", page: "theme", group: "Background", label: "Background colour", hint: "Also shows around a picture that does not fill the window.", ...field(LOOK, "backgroundColor", { kind: "colour" }, "#0b0b0d") },
  { key: "appearance.backgroundCover", page: "theme", group: "Background", label: "Background strength", hint: "Lower lets more of the desktop through.", ...field(LOOK, "backgroundCover", percent(0, 100), 100) },
  { key: "appearance.panelOpacity", page: "theme", group: "Background", label: "Panel opacity", hint: "Lower shows more of what is behind.", ...field(LOOK, "tint", percent(0, 100), 38) },
  { key: "appearance.glass", page: "theme", group: "Glass", label: "Liquid Glass", hint: "macOS 26 or later, with the desktop background.", ...field(LOOK, "glass", SWITCH, false) },
  { key: "appearance.glassClear", page: "theme", group: "Glass", label: "Clear glass", hint: "More wallpaper, less contrast.", ...field(LOOK, "glassClear", SWITCH, false) },
  { key: "appearance.glassOverlay", page: "theme", group: "Glass", label: "Colour over glass", hint: "Raise it if text is hard to read.", ...field(LOOK, "overlay", percent(0, 50), 14) },
  { key: "terminal.gpuRendering", page: "theme", group: "Terminal", label: "Draw terminals on the GPU", hint: "Faster scrolling. Turn off if text shows black boxes. Applies the next time rmux starts.", ...words("rmux.terminal.gpu", "1", "0") },

  // ── Connections ──
  { key: "connections.transport", page: "connections", label: "Default connection", hint: "Low latency (mosh) shows keystrokes at once but keeps a screen, not a history. Hosts without mosh use SSH. Applies to the next session you start.", storage: "rmux.transport.default", type: choice(["mosh", "Low latency"], ["ssh", "SSH"]), fallback: "mosh", get: (raw) => (raw === "ssh" ? "ssh" : "mosh"), set: (_raw, value) => String(value) },
  { key: "connections.installMosh", page: "connections", label: "Install mosh-server on hosts automatically", hint: "Uses the host's package manager, in the background, once per host. Never asks for a password. Turn off for machines that are not yours to change.", ...words("rmux.mosh.autoInstall", "1", "0") },

  // ── System ──
  { key: "updates.automatic", page: "updates", label: "Update automatically", hint: "Checks after launch and every six hours, then asks before restarting.", ...words("rmux.update.auto", "on", "off") },
  { key: "diagnostics.benchmarkLogging", page: "diagnostics", label: "Benchmark logging", hint: "Adds detailed timings to the log.", ...words("rmux.debugLogging", "1", "0", false) },

  // ── Shortcuts ──
  {
    key: "shortcuts", page: "shortcuts", label: "Keyboard shortcuts", hint: 'Only the ones you changed, such as { "progress": "Mod+Shift+Y" }. Mod is ⌘ on a Mac and Ctrl elsewhere.',
    type: { kind: "other", expects: "an object of action names and keys", accepts: (v) => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((k) => typeof k === "string") },
    fallback: {},
    storage: "rmux.shortcuts",
    // Defaults are left out: they differ by platform, and this file may be shared.
    get: (raw) => Object.fromEntries(Object.entries(object(raw)).filter(([id, k]) => typeof k === "string" && id in SHORTCUTS && normalise(k) !== normalise(SHORTCUTS[id as keyof typeof SHORTCUTS]))),
    set: (_raw, value) => JSON.stringify(value),
  },
  {
    key: "prefixShortcuts", page: "shortcuts", label: "Prefix shortcuts", hint: "The tmux-style prefix keys, as changed in Settings.",
    type: { kind: "other", expects: "an object", accepts: (v) => !!v && typeof v === "object" && !Array.isArray(v) },
    fallback: {},
    storage: "rmux.prefix",
    get: (raw) => object(raw),
    set: (_raw, value) => (Object.keys(value as object).length ? JSON.stringify(value) : null),
  },
];

export function accepts(type: SettingType, value: unknown): boolean {
  switch (type.kind) {
    case "switch":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && value >= type.min && value <= type.max;
    case "text":
      return typeof value === "string" && value.length <= type.max;
    case "colour":
      return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
    case "choice":
      return type.options.some((o) => o.value === value);
    case "set":
      return Array.isArray(value) && value.every((v) => type.options.some((o) => o.value === v));
    case "other":
      return type.accepts(value);
  }
}

/** What a setting takes, for a message about a value it does not. */
export function expects(type: SettingType): string {
  switch (type.kind) {
    case "switch":
      return "true or false";
    case "number":
      return `a number from ${type.min} to ${type.max}`;
    case "text":
      return `text of up to ${type.max} characters, in quotes`;
    case "colour":
      return 'a colour like "#1e1e2e"';
    case "choice":
      return `one of ${type.options.map((o) => JSON.stringify(o.value)).join(", ")}`;
    case "set":
      return `a list with any of ${type.options.map((o) => o.value).join(", ")}`;
    case "other":
      return type.expects;
  }
}

/** Written beside a list of shown instruments, so one left out counts as switched
 *  off rather than as new since the list was made (`WidgetRail`). */
export const KNOWN_INSTRUMENTS = { storage: INSTRUMENTS_KNOWN_KEY, text: JSON.stringify(INSTRUMENTS) };
