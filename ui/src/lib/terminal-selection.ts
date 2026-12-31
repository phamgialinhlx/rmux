/**
 * Act on a **file path highlighted in a terminal or Claude pane**.
 *
 * Agents print project paths in their output all day (`chainfie/Plan.docx`,
 * `/home/yitec/repfie/report.pdf`). Selecting one and pressing a chord — or
 * right-clicking it — opens it in rmux's own files browser, or downloads it and
 * opens it with the OS's default app. The path resolves against the session's
 * project folder, so a relative path reads the same place the agent meant.
 *
 * ## Why a selection registry
 *
 * The selection lives inside an xterm mounted in a pane this code cannot reach,
 * and xterm paints to a canvas, so `window.getSelection()` returns nothing. Each
 * terminal (`Terminal.tsx`, `ClaudePanel.tsx`) registers a reader for its own
 * `xterm.getSelection()` keyed by session id — the same shape as
 * `registerPrefixTarget`. A shortcut then asks the active session; the
 * right-click menu asks the pane it fired in.
 */

import { api } from "./api";
import { isTauri } from "./bridge";
import { raiseAlert } from "./alerts";
import { requestView } from "./shortcuts";
import { startDownload } from "./transfer-run";
import { useWorkspace } from "./workspace";

const readers = new Map<string, () => string>();
const remoteCopies = new Map<string, string>();

/** Register a session's terminal as the source of its current selection. */
export function registerTerminalSelection(sessionId: string, read: () => string): () => void {
  readers.set(sessionId, read);
  return () => {
    if (readers.get(sessionId) === read) readers.delete(sessionId);
    remoteCopies.delete(sessionId);
  };
}

/**
 * Record text a program inside the session copied out via **OSC 52**.
 *
 * This is the whole reason the feature works in a fullscreen agent. When Claude
 * (or any TUI) is on the alternate screen it owns the mouse, so a drag is *its*
 * selection, not xterm's — `xterm.getSelection()` stays empty and the highlight
 * on screen belongs to the program. Claude copies that selection by emitting
 * OSC 52 over ssh, which `attachClipboard` decodes; feeding the same text here
 * gives `selectionFor` something to resolve when xterm itself has no selection.
 */
export function noteRemoteCopy(sessionId: string, text: string): void {
  remoteCopies.set(sessionId, text);
}

/**
 * The raw selection for a session, or "" when it has none.
 *
 * xterm's own selection wins when there is one (an ordinary drag, or Option/
 * Shift-drag in a fullscreen pane). Otherwise the last OSC 52 copy stands in,
 * which is the only selection signal a fullscreen agent ever produces.
 */
export function selectionFor(sessionId: string): string {
  try {
    const live = readers.get(sessionId)?.() ?? "";
    if (live.trim()) return live;
  } catch {
    // fall through to the remote copy
  }
  return remoteCopies.get(sessionId) ?? "";
}

/**
 * The path a selection names, cleaned of what tends to cling to it when it is
 * picked out of a sentence — wrapping quotes/backticks/parens and trailing
 * sentence punctuation. A path with a real trailing `)` is rare; a selected
 * `(see report.txt)` is not.
 */
export function cleanPath(raw: string): string {
  let s = raw.trim();
  // A selection that wrapped a line keeps only its first token — a path has no
  // spaces in the cases this serves, and taking the whole wrapped paragraph
  // would never resolve.
  s = s.split(/\s+/)[0] ?? "";
  s = s.replace(/^[('"`\[]+/, "").replace(/[)'"`\].,;:]+$/, "");
  return s;
}

/** Absolute paths pass through; a relative one joins the project folder. */
async function resolveAbs(raw: string, folder: string): Promise<string> {
  const p = cleanPath(raw);
  if (p.startsWith("/") || p.startsWith("~")) return p;
  return api.fsJoin(folder, p);
}

const ALERT_ID = "file-action";
function warn(body: string): void {
  raiseAlert({ sessionId: ALERT_ID, title: "No file path", body, asking: false });
}

/** Resolve the selection to a project + absolute path, or alert and return null. */
async function locate(sessionId: string): Promise<{ projectId: string; abs: string } | null> {
  const sel = cleanPath(selectionFor(sessionId));
  if (!sel) {
    warn("Highlight a file path in the terminal first, then try again.");
    return null;
  }
  const project = useWorkspace.getState().projectOf(sessionId);
  if (!project) {
    warn("This pane has no project to resolve the path against.");
    return null;
  }
  return { projectId: project.id, abs: await resolveAbs(sel, project.folder) };
}

/** Switch the session's pane to its files view and open+select the file there. */
export async function openSelectionInFiles(sessionId: string): Promise<void> {
  const found = await locate(sessionId);
  if (!found) return;
  requestView(sessionId, "files");
  await useWorkspace.getState().openFile(found.projectId, found.abs);
}

/**
 * Download the file to this machine and open it with its default app. Desktop
 * only — the download command does not exist on the web (it would write to the
 * dev host, not the device in your hand), so there the chord falls back to
 * opening the file in rmux's own browser.
 */
export async function downloadSelectionAndOpen(sessionId: string): Promise<void> {
  if (!isTauri()) return openSelectionInFiles(sessionId);
  const found = await locate(sessionId);
  if (!found) return;
  const target = useWorkspace.getState().targetOfProject(found.projectId);
  const landed = await startDownload(target, found.abs);
  await api.fsOpenDownload(landed.path);
}

/** Copy the current selection to the clipboard (for the right-click menu). */
export async function copySelection(sessionId: string): Promise<void> {
  const sel = selectionFor(sessionId);
  if (sel) await navigator.clipboard.writeText(sel);
}
