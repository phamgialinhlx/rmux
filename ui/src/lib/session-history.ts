import { isMac } from "./shortcuts";
import { useWorkspace } from "./workspace";

/**
 * Back/forward through the sessions you have visited — the browser's history
 * buttons, for the rail. `⌘[` steps back to an earlier session, `⌘]` forward
 * again (Windows/Linux: `Ctrl+Shift+[` / `Ctrl+Shift+]`).
 *
 * This is **not** the quick-switcher's MRU (`quick-switch.ts`), which *reorders*
 * by recency: a history keeps the order you walked, so stepping back and forth
 * is stable rather than reshuffling under you every time you land. It is also
 * not `tab.next/prev`, which is positional within one project's tabs.
 *
 * ## Why not the ordinary shortcut table
 *
 * The chord is a bracket, and `shortcuts.ts` matches on `e.key`, which Shift
 * turns into `{`/`}` off macOS and which varies by keyboard layout — the exact
 * fragility that kept tab-switching off `⌘⇧[ ]`. So this matches on **`e.code`**
 * (`BracketLeft`/`BracketRight`), the physical key, which is layout-independent.
 * It listens in the **capture phase** for one reason beyond robustness: on the
 * web build `⌘[` is also the browser's Back, and capturing it first lets
 * `preventDefault` stop the page from navigating away. `⌘` is otherwise ignored
 * by xterm, so nothing is taken from a focused shell that it wanted.
 *
 * Per window, in memory; `activeSession` is per-window state. Seeded from the
 * quick-switcher's persisted recency so `⌘[` jumps to your last session the
 * moment the app opens, not only after you have visited two in this run. Capped
 * at `CAP`.
 */

const CAP = 15;
const MRU_KEY = "rmux.quickSwitch.mru";

/** Sessions visited, oldest → newest. `cursor` is where we are in it. */
let history: string[] = [];
let cursor = -1;
/** True only while a back/forward activation is in flight, so the resulting
 *  `activeSession` change is not recorded as a new visit (which would truncate
 *  the forward entries we are stepping through). */
let navigating = false;

function readMru(): string[] {
  try {
    const raw = localStorage.getItem(MRU_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Record a normal visit — one the operator made, not a back/forward step. */
function visit(id: string): void {
  if (cursor >= 0 && history[cursor] === id) return; // already standing here
  history = history.slice(0, cursor + 1); // a new path drops the forward ones
  history.push(id);
  if (history.length > CAP) history = history.slice(history.length - CAP);
  cursor = history.length - 1;
}

/** Step `delta` through the history, skipping sessions that no longer exist. */
function go(delta: -1 | 1): void {
  const ws = useWorkspace.getState();
  const alive = (id: string) => ws.sessions.some((x) => x.id === id);
  let next = cursor;
  do {
    next += delta;
  } while (next >= 0 && next < history.length && !alive(history[next]!));
  if (next < 0 || next >= history.length) return; // nowhere left to go
  cursor = next;
  navigating = true;
  try {
    ws.openSession(history[cursor]!);
  } finally {
    navigating = false;
  }
}

/** Start tracking and bind the keys. Call once; returns an unsubscribe. */
export function startSessionHistory(): () => void {
  if (history.length === 0) {
    // MRU is most-recent-first; history runs oldest→newest with the cursor on
    // the newest (= current). An id that has since closed is harmless — `go`
    // steps over anything no longer alive.
    const seed = readMru().slice(0, CAP).reverse();
    if (seed.length) {
      history = seed;
      cursor = history.length - 1;
    }
  }
  const first = useWorkspace.getState().activeSession;
  if (first) visit(first);

  const unsub = useWorkspace.subscribe((s, prev) => {
    if (navigating || !s.activeSession || s.activeSession === prev.activeSession) return;
    visit(s.activeSession);
  });

  const onKey = (e: KeyboardEvent) => {
    // ⌘ on macOS, Ctrl+Shift elsewhere (plain Ctrl+[ is ESC in a terminal).
    const mod = isMac() ? e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
    if (!mod) return;
    if (e.code !== "BracketLeft" && e.code !== "BracketRight") return;
    // Fire over a terminal — the point — but yield to a text field or the code
    // editor, where ⌘[ is outdent and the brackets are typed.
    const el = e.target as HTMLElement | null;
    if (el) {
      const typing = el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
      const inEditor = el.closest(".monaco-editor") !== null;
      if ((typing || inEditor) && el.closest(".xterm") === null) return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    go(e.code === "BracketLeft" ? -1 : 1);
  };
  window.addEventListener("keydown", onKey, { capture: true });

  return () => {
    unsub();
    window.removeEventListener("keydown", onKey, { capture: true });
  };
}
