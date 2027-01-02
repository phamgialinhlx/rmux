/**
 * Keeps `~/.rmux/settings.json` and the app's settings the same, both ways.
 *
 * - **The file always exists.** If it is missing it is written, complete, from
 *   the settings in effect.
 * - **A change in the app** is written to the file, touching only that value.
 * - **An edit to the file** is applied to the app when it is saved.
 * - A line deleted from the file goes back to its default, and is listed again.
 * - **A file with a mistake is never rewritten.** The app keeps its settings and
 *   Settings says what is wrong and on which line.
 *
 * Settings are still read from localStorage everywhere (`settings-registry.ts`).
 * Values from the file are put there and announced with a `storage` event, which
 * is how every reader already learns about a change made in another window.
 */
import { useSyncExternalStore } from "react";

import { api, type ConfigFile } from "./api";
import { listen } from "./bridge";
import { KNOWN_INSTRUMENTS, SETTINGS, type Setting } from "./settings-registry";
import { editSettingsText, newSettingsText, readSettingsText, type SettingsText } from "./settings-text";

const FILE = "settings.json";
/** Settings that have been in the file before: if one is missing now, it was
 *  deleted. One not in this list is new to this version, and keeps its value. */
const SEEN_KEY = "rmux.settings.seen";

export type SettingsFileState = {
  /** `null` where there is no file (the web shell). */
  path: string | null;
  text: string | null;
  problems: SettingsText["problems"];
  /** Nothing is saved to the file until this is fixed. */
  broken: boolean;
  /** The file could not be read or written. */
  error: string | null;
  /** Counts edits that came from the file, for panels that read only once. */
  revision: number;
};

let state: SettingsFileState = { path: null, text: null, problems: [], broken: false, error: null, revision: 0 };
const listeners = new Set<() => void>();
const update = (next: Partial<SettingsFileState>) => {
  state = { ...state, ...next };
  for (const fn of listeners) fn();
};

export function useSettingsFile(): SettingsFileState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

/* --------------------------------------------------------- localStorage */

const native = typeof Storage === "undefined" ? null : { set: Storage.prototype.setItem, remove: Storage.prototype.removeItem };
const byStorage = new Map<string, Setting[]>();
for (const s of SETTINGS) byStorage.set(s.storage, [...(byStorage.get(s.storage) ?? []), s]);

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

/** Store it and tell this window's readers, as the browser tells every other. */
function announce(key: string, next: string | null): void {
  const previous = stored(key);
  if (previous === next) return;
  if (next === null) native!.remove.call(localStorage, key);
  else native!.set.call(localStorage, key, next);
  window.dispatchEvent(new StorageEvent("storage", { key, oldValue: previous, newValue: next, storageArea: localStorage, url: location.href }));
}

export const settingValue = (setting: Setting): unknown => setting.get(stored(setting.storage));

/** Change a setting from a control. False when it could not be stored. */
export function setSetting(setting: Setting, value: unknown): boolean {
  try {
    announce(setting.storage, setting.set(stored(setting.storage), value));
  } catch {
    return false;
  }
  changed(setting.storage);
  return true;
}

export function useSetting(setting: Setting): unknown {
  const raw = useSyncExternalStore(
    (fn) => {
      window.addEventListener("storage", fn);
      return () => window.removeEventListener("storage", fn);
    },
    () => stored(setting.storage),
  );
  return setting.get(raw);
}

/**
 * Hear every write to a setting, whichever code makes it.
 *
 * Settings are written from a dozen modules, and one that forgot to report itself
 * would leave the file quietly out of date — so this listens at the one place
 * they all go through instead of asking each of them.
 */
function watchWrites(): void {
  Storage.prototype.setItem = function (key: string, value: string) {
    native!.set.call(this, key, value);
    if (this === localStorage) changed(key);
  };
  Storage.prototype.removeItem = function (key: string) {
    native!.remove.call(this, key);
    if (this === localStorage) changed(key);
  };
}

/* ------------------------------------------------------- app → the file */

/** Changed here and not in the file yet. */
const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let writing = false;

function changed(storageKey: string): void {
  const settings = byStorage.get(storageKey);
  if (!settings || state.path === null) return;
  for (const s of settings) pending.add(s.key);
  clearTimeout(timer);
  // A slider reports every step; the file wants where it stopped.
  timer = setTimeout(() => void flush(), 250);
}

async function flush(): Promise<void> {
  clearTimeout(timer);
  if (writing || state.path === null) return;
  writing = true;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const sending = [...pending];
      const file = readSettingsText(state.text ?? "");
      if (file.broken) return;
      const changes = new Map<string, unknown>();
      for (const s of SETTINGS) {
        if (pending.has(s.key) || !file.present.has(s.key)) changes.set(s.key, settingValue(s));
      }
      const next = state.text?.trim() ? editSettingsText(state.text, changes) : newSettingsText(settingValue);
      pending.clear();
      if (next === state.text) break;
      try {
        const saved = await api.configWrite(FILE, next, state.text);
        update({ ...describe(saved.text), error: null });
        if (pending.size === 0) break;
      } catch (e) {
        // Edited outside since we read it: take that version, then make our
        // change to it. Ours are still pending, so they are not overwritten.
        for (const key of sending) pending.add(key);
        const now = await api.configRead(FILE);
        if (now.text === state.text) throw e;
        apply(now);
      }
    }
    remember();
  } catch (e) {
    update({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    writing = false;
  }
}

const describe = (text: string | null) => {
  const { problems, broken } = readSettingsText(text ?? "");
  return { text, problems, broken };
};

const remember = () => announce(SEEN_KEY, JSON.stringify(SETTINGS.map((s) => s.key)));

/* ------------------------------------------------------- the file → app */

function apply(file: ConfigFile): void {
  const read = readSettingsText(file.text ?? "");
  let seen: unknown = null;
  try {
    seen = JSON.parse(stored(SEEN_KEY) ?? "null");
  } catch {
    // As if nothing had been seen: nothing is reset.
  }
  const wasThere = new Set(Array.isArray(seen) ? seen : []);

  if (!read.broken && file.text?.trim()) {
    for (const [storage, settings] of byStorage) {
      let raw = stored(storage);
      for (const s of settings) {
        if (pending.has(s.key)) continue;
        let value: unknown;
        if (read.values.has(s.key)) value = read.values.get(s.key);
        else if (!read.present.has(s.key) && wasThere.has(s.key)) value = s.fallback;
        else continue;
        // Compared as values: rewriting an equal one would announce a change
        // that did not happen.
        if (JSON.stringify(s.get(raw)) !== JSON.stringify(value)) raw = s.set(raw, value);
      }
      if (storage === "rmux.widgetRail.enabled" && raw !== stored(storage)) announce(KNOWN_INSTRUMENTS.storage, KNOWN_INSTRUMENTS.text);
      announce(storage, raw);
    }
  }
  update({ path: file.path, text: file.text, problems: read.problems, broken: read.broken, error: null, revision: state.revision + 1 });
}

/** Save text typed by hand in Settings. Refused if the file moved on meanwhile. */
export async function saveSettingsText(text: string, expected: string | null): Promise<void> {
  const file = await api.configWrite(FILE, text, expected);
  apply(file);
  await flush();
}

export const openConfigFile = (name: "settings.json" | "rmux.css" | "theme.toml") => api.configOpen(name);

async function refresh(): Promise<void> {
  try {
    const file = await api.configRead(FILE);
    if (state.path !== null && file.text === state.text) return;
    apply(file);
    await flush();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // The web shell has no file; its settings stay in the browser.
    if (!/^Command config_\w+ not found/i.test(message)) update({ error: message });
  }
}

export async function initSettingsFile(): Promise<void> {
  watchWrites();
  // Catches an edit the folder watch cannot see: a symlinked file changed at its
  // real location.
  window.addEventListener("focus", () => void refresh());
  window.addEventListener("pagehide", () => void flush());
  try {
    await listen<ConfigFile>("config-changed", ({ payload }) => {
      if (payload.name !== FILE) return;
      if (payload.external) {
        apply(payload);
        void flush();
      } else if (!writing) update({ path: payload.path, ...describe(payload.text) });
    });
  } catch {
    // Still picked up on focus and at the next launch.
  }
  await refresh();
}
