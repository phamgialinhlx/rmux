/**
 * The operator's own CSS, applied over everything else: `~/.rmux/rmux.css`.
 *
 * **The file is canonical** (`src-tauri/src/config_file.rs`). Settings edits it, any
 * editor may too, and an edit from either repaints every window. localStorage
 * holds a copy only so it can be applied before the first paint. In the web
 * shell there is no file, and that copy is all there is.
 *
 * ## Why the file always wins
 *
 * A `<style>` last in `<head>` beats the design system on document order. It does
 * **not** beat the theme or the size settings, which are inline on `<html>` — so
 * `:root { --text: #fff; }` used to do nothing at all. Variables set on the root
 * are therefore marked `!important` once parsed (`promoteRootVariables`).
 *
 * ## What it deliberately does not do
 *
 * **It never runs script.** The text goes into a `<style>` element's
 * `textContent`, which the CSS parser reads and nothing else does — `innerHTML`
 * would let a pasted `<script>` run in a webview that can reach Tauri IPC.
 *
 * **It is not applied to the Settings window.** One rule can hide the whole app,
 * and the way back has to stay visible.
 */
import { useRef, useState, useSyncExternalStore } from "react";

import { api, type ConfigFile } from "./api";
import { listen } from "./bridge";

const CACHE_KEY = "rmux.userCss";
/** Set once the file has been read: from then on no file means no CSS. Before
 *  that, the cache is CSS typed into an older rmux and moves into the file. */
const MOVED_KEY = "rmux.userCss.inFile";
/** CSS from an older rmux, kept when a file was already there to win over it. */
const OLD_KEY = "rmux.userCss.old";
const ELEMENT_ID = "rmux-user-css";

const FILE = "rmux.css";
/** The file always exists, so there is always something to open and edit. */
const STARTER = `/* Your own styles, applied on top of rmux as soon as you save.
   Every variable is listed in docs/customizing.md. */

:root {
  /* --text: #ffffff; */
  /* --sidebar-row-height: 28px; */
}
`;

export type UserCssState = {
  /** `null` only until the file has answered, or in a browser with none kept. */
  css: string | null;
  /** `null`: no file here (the web shell), so it is kept in this browser. */
  path: string | null;
  /** The file exists and could not be read. Nothing may write over it. */
  error: string | null;
  /** False until the file has answered. */
  ready: boolean;
};

const get = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const put = (key: string, value: string | null): boolean => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
};

let state: UserCssState = { css: get(CACHE_KEY), path: null, error: null, ready: false };
let paints = false;
const listeners = new Set<() => void>();

function update(next: Partial<UserCssState>): void {
  state = { ...state, ...next };
  if (paints) paint(state.css ?? "");
  for (const fn of listeners) fn();
}

export function useUserCss(): UserCssState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

/* ------------------------------------------------------------- painting */

/** Every rule that applies to `<html>`, including inside `@media` and friends. */
function rootRules(rules: CSSRuleList, visit: (style: CSSStyleDeclaration) => void): void {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSStyleRule && /(^|,)\s*(:root|html)\b[^\s>+~,]*\s*(,|$)/.test(rule.selectorText)) visit(rule.style);
    const nested = (rule as Partial<CSSGroupingRule>).cssRules;
    if (nested) rootRules(nested, visit);
  }
}

const customProperties = (style: CSSStyleDeclaration) => Array.from(style).filter((name) => name.startsWith("--"));

function paint(css: string): void {
  let element = document.getElementById(ELEMENT_ID) as HTMLStyleElement | null;
  if (!css.trim()) {
    element?.remove();
    return;
  }
  if (!element) {
    element = document.createElement("style");
    element.id = ELEMENT_ID;
  }
  // `textContent`, never `innerHTML`. See the module comment.
  element.textContent = css;
  // Last in the document again: the new UI's stylesheet arrives after startup.
  if (element !== document.head.lastElementChild) document.head.appendChild(element);
  if (element.sheet) {
    rootRules(element.sheet.cssRules, (style) => {
      for (const name of customProperties(style)) style.setProperty(name, style.getPropertyValue(name), "important");
    });
  }
}

/** The variables this CSS sets on the root, so Settings can say which of its own
 *  controls are overridden. Parsed without being applied. */
export function rootVariables(css: string | null): Set<string> {
  const names = new Set<string>();
  if (!css?.trim()) return names;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  rootRules(sheet.cssRules, (style) => {
    for (const name of customProperties(style)) names.add(name);
  });
  return names;
}

/* ------------------------------------------------------------- the file */

/** Before the first paint: the last known CSS, so a launch does not flash. */
export function paintUserCssEarly(): void {
  paints = true;
  update({});
}

/** Put it last again, once a stylesheet loaded later has joined the document. */
export const repaintUserCss = (): void => update({});

function ingest(file: ConfigFile): void {
  put(CACHE_KEY, file.text);
  put(MOVED_KEY, "1");
  update({ css: file.text, path: file.path, error: null, ready: true });
}

async function refresh(): Promise<void> {
  try {
    const file = await api.configRead(FILE);
    const typed = get(MOVED_KEY) === "1" ? null : get(CACHE_KEY);
    if (file.text === null) {
      // Two windows may both find it missing; the second is refused, and reads
      // what the first one wrote.
      ingest(await api.configWrite(FILE, typed?.trim() ? typed : STARTER, null).catch(() => api.configRead(FILE)));
      return;
    }
    if (typed?.trim() && typed !== file.text) put(OLD_KEY, typed);
    ingest(file);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // How both shells say the command does not exist here: the web has no file.
    if (/^Command config_\w+ not found/i.test(message)) update({ path: null, error: null, ready: true });
    else update({ error: message, ready: true });
  }
}

export async function initUserCss(): Promise<void> {
  window.addEventListener("storage", (e) => {
    // With a file, the file is what other windows are told about.
    if (state.ready && state.path === null && !state.error && e.key === CACHE_KEY) update({ css: e.newValue });
  });
  // Covers what a watch on the folder cannot see: a symlinked file edited at its
  // real location.
  window.addEventListener("focus", () => void refresh());
  try {
    await listen<ConfigFile>("config-changed", ({ payload }) => {
      if (payload.name !== FILE) return;
      ingest(payload);
      if (payload.text === null) void refresh();
    });
  } catch {
    // Still picked up on focus and at the next launch.
  }
  await refresh();
}

/**
 * Save, refusing when the file no longer holds `expected`, so typing in Settings
 * can never erase an edit made in another program.
 */
export async function saveUserCss(css: string, expected: string | null): Promise<void> {
  if (state.path !== null) {
    ingest(await api.configWrite(FILE, css, expected));
    return;
  }
  if (!put(CACHE_KEY, css)) throw new Error("Could not save. Storage is full.");
  update({ css });
}

/**
 * The text in a CSS editor. Saved on every keystroke, one write at a time and
 * always the newest text; after a refused save it is kept until `showFile`.
 */
export function useCssDraft(): { text: string; error: string | null; edit: (text: string) => void; showFile: () => void } {
  const file = useUserCss();
  /** What is in the box while it differs from the file; `null` follows the file. */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The file's contents the draft started from, and the newest text to save. */
  const base = useRef<string | null>(null);
  const latest = useRef<string | null>(null);
  const saving = useRef(false);

  const save = async (text: string) => {
    if (latest.current === null) base.current = file.css;
    latest.current = text;
    setDraft(text);
    if (saving.current) return;
    saving.current = true;
    try {
      let written: string | null = null;
      while (latest.current !== null && latest.current !== written) {
        written = latest.current;
        await saveUserCss(written, base.current);
        base.current = written;
      }
      latest.current = null;
      setDraft(null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      saving.current = false;
    }
  };

  return {
    text: draft ?? file.css ?? "",
    error,
    edit: (text) => void save(text),
    showFile: () => {
      latest.current = null;
      setDraft(null);
      setError(null);
    },
  };
}
