import { useMemo, useSyncExternalStore } from "react";

import type { UiVersion } from "./ui-version";

/**
 * Which optional controls the bottom bar shows.
 *
 * Only the *button*: hiding one never switches its feature off, and switching a
 * feature off is its own setting. Alerts (a waiting session, a transfer, an
 * update) are not listed here, because those appear only when there is something
 * to say.
 */
export type BarItem = "progress" | "handsFree" | "layouts";
export type BarItems = Record<BarItem, boolean>;

const KEY = "rmux.bottomBar";
const CHANGED = "rmux:bottom-bar-changed";

/** The new UI starts without PROGRESS; its TODAY instrument opens it. */
const defaults = (ui: UiVersion): BarItems => ({ progress: ui !== "next", handsFree: true, layouts: true });

/** Only explicit choices are stored, so an untouched item follows its default. */
export function resolveBarItems(raw: string | null, ui: UiVersion): BarItems {
  const items = defaults(ui);
  try {
    const stored = JSON.parse(raw ?? "{}") as Partial<Record<BarItem, unknown>> | null;
    for (const id of Object.keys(items) as BarItem[]) {
      const value = stored?.[id];
      if (typeof value === "boolean") items[id] = value;
    }
  } catch {
    // Unreadable: the defaults.
  }
  return items;
}

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** False when it could not be stored. */
export function setBarItem(id: BarItem, shown: boolean): boolean {
  let stored: unknown = null;
  try {
    stored = JSON.parse(read() ?? "{}");
  } catch {
    // Replaced below.
  }
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...(stored as object | null), [id]: shown }));
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(CHANGED));
  return true;
}

function subscribe(fn: () => void): () => void {
  window.addEventListener("storage", fn);
  window.addEventListener(CHANGED, fn);
  return () => {
    window.removeEventListener("storage", fn);
    window.removeEventListener(CHANGED, fn);
  };
}

export function useBarItems(ui: UiVersion): BarItems {
  const raw = useSyncExternalStore(subscribe, read);
  return useMemo(() => resolveBarItems(raw, ui), [raw, ui]);
}
