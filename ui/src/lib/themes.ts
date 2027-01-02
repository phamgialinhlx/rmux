/**
 * Every theme there is, and which one is on.
 *
 * - **Each theme is a file**, `~/.rmux/themes/<id>.css`, the ones rmux ships
 *   included. A missing one of those is written again; one nobody edited is brought
 *   up to date with the app; one somebody edited is left alone.
 * - **Which one is on** is in `settings.json` (`theme.*` in `settings-registry.ts`).
 * - A change here is on screen at once and in the file a moment later. A change to
 *   the file is on screen when it is saved.
 *
 * Without files (the web shell) edited themes are kept in this browser.
 */
import { useSyncExternalStore } from "react";

import { api, type ConfigFile } from "./api";
import { listen } from "./bridge";
import { setSetting, settingValue } from "./settings-file";
import { SETTINGS, type Setting } from "./settings-registry";
import { DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME, DEFAULT_THEME, isLight, type Theme } from "./theme";
import { ORIGINAL_IDS, editTheme, fileOf, idOf, labelOf, original, readTheme, slug, themeChanges, writeTheme, type ThemeProblem } from "./theme-file";
import { applyTheme, cacheTheme } from "./theme-runtime";

export type ThemeEntry = {
  /** The file's name without `.css`; what `settings.json` holds. */
  id: string;
  /** `theme.name` is the name to show. */
  theme: Theme;
  text: string;
  /** `null`: no file here, so it is kept in this browser. */
  path: string | null;
  problems: ThemeProblem[];
  /** Shipped with rmux: it can be reset, and cannot be deleted. */
  builtIn: boolean;
  /** Its colours are not the ones rmux ships. */
  edited: boolean;
};

const setting = (key: string): Setting => SETTINGS.find((s) => s.key === key)!;
const NAME = setting("theme.name");
const FOLLOW = setting("theme.followSystem");
const LIGHT = setting("theme.light");
const DARK = setting("theme.dark");
const CHOICE_KEY = NAME.storage;

/** What rmux last wrote for each theme it ships, so an unedited one is known. */
const WRITTEN_KEY = "rmux.themes.written";
/** Set once `theme.toml` has been brought over. */
const IMPORTED_KEY = "rmux.themes.imported";
/** Edited themes, where there are no files. */
const LOCAL_KEY = "rmux.themes.local";

type Held = {
  id: string;
  text: string;
  /** What the file held when last heard of; differs from `text` until saved. */
  saved: string;
  path: string | null;
  theme: Theme;
  problems: ThemeProblem[];
  /** Set here and not in the file yet, to put back if the file moved on. */
  unsaved: Record<string, string>;
};
/** By lower-case id: a file is found whatever the case, as on the disks that
 *  cannot tell "Nord.css" from "nord.css". */
const held = new Map<string, Held>();
const keyOf = (id: string) => id.toLowerCase();

export type ThemesState = {
  entries: ThemeEntry[];
  /** The ids in `settings.json`, whether or not there is such a theme. */
  choice: { name: string; follow: boolean; light: string; dark: string };
  /** The id of the theme on screen. */
  shown: string;
  /** The last thing that could not be saved. */
  error: string | null;
};
let local = false;
let error: string | null = null;
const listeners = new Set<() => void>();

const readChoice = (): ThemesState["choice"] => ({
  name: settingValue(NAME) as string,
  follow: settingValue(FOLLOW) as boolean,
  light: settingValue(LIGHT) as string,
  dark: settingValue(DARK) as string,
});

const parsed = (key: string): Record<string, string> => {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, string> | null) ?? {};
  } catch {
    return {};
  }
};
const store = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

/* ------------------------------------------------------------- the state */

function hold(id: string, text: string, path: string | null, saved = text, unsaved: Record<string, string> = {}): void {
  const before = held.get(keyOf(id));
  held.set(keyOf(id), { id, text, saved, path, unsaved, ...readTheme(text, id, before?.theme) });
}
for (const id of ORIGINAL_IDS) hold(id, writeTheme(original(id)!, id), null);

function differs(t: Theme, from: Theme): boolean {
  return Object.keys(themeChanges(from, t)).length > 0 || (t.radius ?? 4) !== (from.radius ?? 4) || isLight(t) !== isLight(from);
}

/** rmux's own first, in their usual order, then the rest by name. */
function list(): ThemeEntry[] {
  const order = new Map(ORIGINAL_IDS.map((id, i) => [id, i]));
  const names = new Set<string>();
  return [...held.values()]
    .sort((a, b) => (order.get(keyOf(a.id)) ?? 999) - (order.get(keyOf(b.id)) ?? 999) || a.id.localeCompare(b.id))
    .map((h) => {
      // "my-theme" and "my theme" would read the same; then show the file's name.
      const name = names.has(h.theme.name) ? h.id : h.theme.name;
      names.add(name);
      const from = original(h.id);
      return { id: h.id, text: h.text, path: h.path, problems: h.problems, theme: { ...h.theme, name }, builtIn: !!from, edited: !!from && differs(h.theme, from) };
    });
}

/** What the OS appearance is right now, or null where it cannot be read. */
export function osAppearance(): "light" | "dark" | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : null;
}

const wanted = (c: ThemesState["choice"]) => {
  const os = c.follow ? osAppearance() : null;
  return os === "dark" ? c.dark : os === "light" ? c.light : c.name;
};

function compute(): ThemesState {
  const choice = readChoice();
  const entries = list();
  // A theme that is gone must not leave the app with no colours.
  const shown = entries.find((e) => keyOf(e.id) === keyOf(wanted(choice)))?.id ?? slug(DEFAULT_THEME.name);
  return { entries, choice, shown, error };
}
let state: ThemesState = compute();
let painted = "";

/** Recompute, tell the UI, and paint if what should be on screen is different —
 *  only then, because the current Settings may be previewing another theme. */
function update(): void {
  state = compute();
  const { theme } = state.entries.find((e) => e.id === state.shown)!;
  const next = JSON.stringify(theme);
  if (next !== painted) {
    painted = next;
    applyTheme(theme);
    cacheTheme(theme);
  }
  for (const fn of listeners) fn();
}

export const themesState = (): ThemesState => state;
export function subscribeTheme(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const useThemes = (): ThemesState => useSyncExternalStore(subscribeTheme, themesState);

/* --------------------------------------------------------------- changing */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Write one theme. `expected`: what the file must still hold; `null`, no file. */
async function write(id: string, text: string, expected: string | null, separate: boolean): Promise<void> {
  if (local) {
    if (!store(LOCAL_KEY, { ...parsed(LOCAL_KEY), [id]: text })) throw new Error("Could not save. Storage is full.");
    hold(id, text, null);
  } else {
    const file = await api.configWrite(fileOf(id), text, expected, separate);
    hold(id, text, file.path);
  }
  error = null;
  update();
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Map<string, Promise<void>>();

/** Save what was set in the window, over whatever the file holds by now. */
async function save(key: string): Promise<void> {
  clearTimeout(timers.get(key));
  timers.delete(key);
  await saving.get(key);
  const run = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const h = held.get(key);
      if (!h || h.text === h.saved) return;
      const { id, text } = h;
      const sending = h.unsaved;
      try {
        if (local) return await write(id, text, null, false);
        const file = await api.configWrite(fileOf(id), text, h.saved);
        // Dragging goes on while this one is being written.
        const now = held.get(key);
        if (now) hold(now.id, now.text, file.path, text, now.text === text ? {} : now.unsaved);
        error = null;
      } catch (e) {
        const file = await api.configRead(fileOf(id)).catch(() => null);
        const now = held.get(key);
        if (!file?.text || !now || file.text === h.saved) {
          // Show what is really in the file, and say why.
          if (now) hold(id, h.saved, h.path);
          error = message(e);
          return update();
        }
        const mine = { ...sending, ...now.unsaved };
        hold(id, editTheme(file.text, mine), file.path, file.text, mine);
      }
      update();
    }
  };
  const done = run().finally(() => saving.delete(key));
  saving.set(key, done);
  await done;
}

/** Change colours, by their names in the file. */
export function setColours(id: string, values: Record<string, string>): void {
  const key = keyOf(id);
  const h = held.get(key);
  if (!h) return;
  hold(h.id, editTheme(h.text, values), h.path, h.saved, { ...h.unsaved, ...values });
  update();
  // Not put off by each new value, so other windows follow a long drag.
  if (!timers.has(key)) timers.set(key, setTimeout(() => void save(key), 150));
}

/** Save the text of a theme's file, typed by hand or brought back. */
export async function saveThemeText(id: string, text: string, expected: string, separate = false): Promise<void> {
  // A colour picked just before is in `expected` and may still be on its way.
  await save(keyOf(id));
  await write(id, text, expected, separate);
}

export async function resetTheme(id: string): Promise<void> {
  const from = original(id);
  const h = held.get(keyOf(id));
  if (!from || !h) return;
  await save(keyOf(id));
  const text = writeTheme(from, keyOf(id));
  await write(h.id, text, held.get(keyOf(id))!.saved, true);
  remember({ [keyOf(id)]: text });
}

const freeId = (wish: string) => {
  let id = wish;
  for (let n = 2; held.has(id); n++) id = `${wish}-${n}`;
  return id;
};

/** Copy a theme under a new name, and answer with its id. */
export async function duplicateTheme(id: string): Promise<string> {
  const from = state.entries.find((e) => keyOf(e.id) === keyOf(id))!;
  const copy = freeId(slug(`${from.theme.name} copy`));
  await write(copy, writeTheme(from.theme, copy), null, true);
  return copy;
}

export async function removeTheme(id: string): Promise<void> {
  const key = keyOf(id);
  await save(key);
  const h = held.get(key);
  if (!h || original(id)) return;
  if (local) {
    const { [h.id]: _gone, ...rest } = parsed(LOCAL_KEY);
    store(LOCAL_KEY, rest);
  } else await api.configRemove(fileOf(h.id), h.saved);
  held.delete(key);
  for (const s of [NAME, LIGHT, DARK]) if (keyOf(settingValue(s) as string) === key) setSetting(s, s.fallback);
  error = null;
  update();
}

/** Turn a theme on: while following the system, for the side it belongs to. */
export function chooseTheme(id: string): boolean {
  const entry = state.entries.find((e) => keyOf(e.id) === keyOf(id));
  if (!entry) return false;
  return setSetting(!state.choice.follow ? NAME : isLight(entry.theme) ? LIGHT : DARK, entry.id);
}

/* ------------------------------------------------- the files, at startup */

/** Short and not secret: only ever compared with itself. */
const fingerprint = (text: string) => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}:${h}`;
};
const remember = (texts: Record<string, string>) =>
  store(WRITTEN_KEY, { ...parsed(WRITTEN_KEY), ...Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, fingerprint(text)])) });

/** Write the themes rmux ships that are missing, and update those nobody edited. */
async function install(files: Map<string, ConfigFile>): Promise<void> {
  const before = parsed(WRITTEN_KEY);
  const now: Record<string, string> = {};
  for (const id of ORIGINAL_IDS) {
    const text = writeTheme(original(id)!, id);
    const file = files.get(id);
    try {
      if (!file) await write(id, text, null, false);
      else if (file.text !== text && before[id] === fingerprint(file.text!)) await write(idOf(file.name), text, file.text, false);
      else if (file.text !== text) continue;
      now[id] = text;
    } catch (e) {
      // Two windows may both find it missing; the second is refused and reads
      // what the first one wrote.
      const there = await api.configRead(fileOf(id)).catch(() => null);
      if (there?.text != null) hold(id, there.text, there.path);
      else error = message(e);
    }
  }
  remember(now);
}

/** Bring over what an older rmux kept in `theme.toml`, once. The file stays. */
async function importOld(): Promise<void> {
  if (localStorage.getItem(IMPORTED_KEY) === "1") return;
  const old = await api.themeLegacy();
  if (old) {
    const ids = new Map<string, string>();
    for (const theme of old.userThemes) {
      let id = slug(theme.name);
      if (original(id)) id = `${id}-mine`;
      const text = writeTheme(theme, id);
      // There already when an earlier try stopped half way.
      if (held.get(id)?.text !== text) {
        id = freeId(id);
        await write(id, writeTheme(theme, id), null, false);
      }
      ids.set(theme.name, id);
    }
    if (localStorage.getItem(CHOICE_KEY) === null) {
      const named = (name: string | undefined, or: string) => ids.get(name ?? "") ?? (name && original(slug(name)) ? slug(name) : slug(or));
      setSetting(NAME, named(old.active, DEFAULT_THEME.name));
      setSetting(FOLLOW, old.autoSwitch === true);
      setSetting(LIGHT, named(old.lightName, DEFAULT_LIGHT_THEME));
      setSetting(DARK, named(old.darkName, DEFAULT_DARK_THEME));
    }
  }
  localStorage.setItem(IMPORTED_KEY, "1");
}

function ingest(file: ConfigFile): void {
  const id = idOf(file.name);
  const key = keyOf(id);
  const h = held.get(key);
  if (file.text === null) {
    if (original(id)) {
      // Deleting one that ships with rmux is asking for it as it was.
      hold(key, writeTheme(original(id)!, key), file.path);
      // Every window hears this; the one that is refused hears of the other's.
      if (file.external) void write(key, held.get(key)!.text, null, false).catch(() => undefined);
    } else held.delete(key);
  } else if (h && h.saved === file.text) return;
  // A save of ours is on its way, and takes this version into account.
  else if (h && h.text !== h.saved && !file.external) return;
  else if (h && Object.keys(h.unsaved).length > 0) hold(id, editTheme(file.text, h.unsaved), file.path, file.text, h.unsaved);
  else hold(id, file.text, file.path);
  update();
}

async function refresh(): Promise<void> {
  if (local) return;
  const files = await api.configThemes();
  for (const file of files) ingest({ ...file, external: true });
  const there = new Set(files.map((f) => f.name));
  for (const h of [...held.values()]) {
    if (h.path !== null && !there.has(fileOf(h.id))) ingest({ name: fileOf(h.id), text: null, path: h.path, external: true });
  }
}

/** Read the files and keep up with them. Resolves once this machine's own themes
 *  and choice are in place, so `settings.json` is not written before they are. */
export async function initThemes(): Promise<void> {
  window.addEventListener("storage", (e) => {
    if (e.key === CHOICE_KEY || e.key === null) update();
    if (local && e.key === LOCAL_KEY) {
      for (const [id, text] of Object.entries(parsed(LOCAL_KEY))) hold(id, text, null);
      update();
    }
  });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", update);
  try {
    const files = (await api.configThemes()) ?? [];
    for (const file of files) hold(idOf(file.name), file.text!, file.path);
    await listen<ConfigFile>("config-changed", ({ payload }) => {
      if (payload.name.startsWith("themes/")) ingest(payload);
    }).catch(() => undefined);
    await install(new Map(files.map((f) => [keyOf(idOf(f.name)), f])));
    await importOld().catch((e: unknown) => console.warn("rmux: the themes in theme.toml were not brought over", e));
    // An edit the folder watch cannot see: a symlinked file changed where it is.
    window.addEventListener("focus", () => void refresh().catch(() => undefined));
    window.addEventListener("pagehide", () => {
      for (const key of timers.keys()) void save(key);
    });
  } catch (e) {
    // How each shell says there are no files here.
    local = /^(Command config_\w+ not found|Not running in)/i.test((e as { message?: string })?.message ?? message(e));
    if (local) for (const [id, text] of Object.entries(parsed(LOCAL_KEY))) hold(id, text, null);
    else error = message(e);
  }
  update();
}

/* ------------------------------------- by name, for the current Settings */

/**
 * The current UI stages a theme and commits it on Apply, and copies a built-in
 * before editing it. It knows themes by the name on their button.
 */
export type AutoSwitch = { on: boolean; light: string; dark: string };
const byName = (name: string) => state.entries.find((e) => e.theme.name === name);
const nameOf = (id: string) => state.entries.find((e) => keyOf(e.id) === keyOf(id))?.theme.name ?? labelOf(id);

export function themeSnapshot(): { active: string; all: Theme[]; auto: AutoSwitch } {
  const { entries, choice } = state;
  return {
    active: nameOf(choice.name),
    all: entries.map((e) => e.theme),
    auto: { on: choice.follow, light: nameOf(choice.light), dark: nameOf(choice.dark) },
  };
}

export const resolve = (name: string): Theme => byName(name)?.theme ?? DEFAULT_THEME;

/** The theme *name* that should be on screen for a given active + auto setting. */
export const effectiveName = (active: string, a: AutoSwitch) => wanted({ name: active, follow: a.on, light: a.light, dark: a.dark });

const choose = (s: Setting, value: unknown) => {
  if (!setSetting(s, value)) throw new Error("Could not save that change. Storage is full.");
};
const idNamed = (name: string) => byName(name)?.id ?? slug(name);
export const setActiveTheme = (name: string) => choose(NAME, idNamed(name));
export function setAutoSwitch(a: AutoSwitch): void {
  choose(FOLLOW, a.on);
  choose(LIGHT, idNamed(a.light));
  choose(DARK, idNamed(a.dark));
}

export async function saveTheme(theme: Theme): Promise<void> {
  const there = byName(theme.name);
  if (there) await write(there.id, editTheme(there.text, themeChanges(there.theme, theme)), held.get(keyOf(there.id))!.saved, true);
  else await write(slug(theme.name), writeTheme(theme, slug(theme.name)), null, true);
}
export const deleteTheme = (name: string) => removeTheme(idNamed(name));
/** The name a copy of `base` gets. */
export const copyName = (base: string) => labelOf(freeId(slug(`${base} copy`)));
