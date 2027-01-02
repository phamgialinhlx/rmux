import { useSyncExternalStore } from "react";

/**
 * Whether Progress runs at all: the page, its shortcut, the TODAY instrument
 * and the recording behind them (focus time, prompts, commands, tasks).
 *
 * Off means off — nothing is counted while it is off — but what was already
 * recorded is kept. **Absent means on**, so nobody's tally stops by surprise.
 */
const KEY = "rmux.progress";
const CHANGED = "rmux:progress-setting-changed";

export function progressEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

/** False when it could not be stored, so the switch never claims a change it did not make. */
export function setProgressEnabled(on: boolean): boolean {
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(CHANGED));
  return true;
}

/** `storage` carries the change from the Settings window to the workbench. */
function subscribe(fn: () => void): () => void {
  window.addEventListener("storage", fn);
  window.addEventListener(CHANGED, fn);
  return () => {
    window.removeEventListener("storage", fn);
    window.removeEventListener(CHANGED, fn);
  };
}

export const useProgressEnabled = (): boolean => useSyncExternalStore(subscribe, progressEnabled);
