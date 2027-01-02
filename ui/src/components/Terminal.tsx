import { useEffect, useRef, useState } from "react";
import { Terminal as Xterm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Channel, invoke } from "../lib/bridge";
import "@xterm/xterm/css/xterm.css";

import { hasBackend, type TargetRef } from "../lib/api";
import { settleResize } from "../lib/terminal-resize";
import { record } from "../lib/activity";
import { attachImeReplace } from "../lib/ime-replace";
import { attachClipboard } from "../lib/terminal-clipboard";
import { terminalTheme } from "../lib/terminal-theme";
import { FOCUS_EVENT } from "../lib/shortcuts";
import { useWorkspace } from "../lib/workspace";
import { registerPrefixTarget } from "../lib/prefix-runtime";
import { noteRemoteCopy, registerTerminalSelection } from "../lib/terminal-selection";
import { SelectionContextMenu } from "./SelectionContextMenu";
import type { MenuAt } from "./Menu";
import { readMonoStack } from "../lib/fonts";
import { scaledFontSize, remeasureOnFontLoad } from "../lib/terminal-font";

/** The size at 100%. Scaled by TEXT SIZE through xterm's own option. */
const TERM_FONT_BASE = 13;
import { PanelLoader } from "./PanelLoader";
import { loadGpuRenderer } from "../lib/gpu-renderer";
import { outputWriter } from "../lib/terminal-output";

/**
 * A terminal.
 *
 * The PTY lives in Rust and **outlives this component**. On mount the view either
 * attaches to an existing PTY or opens a new one; on unmount it detaches without
 * killing anything. That distinction is what makes the terminal stable: a
 * remount for any reason — a layout change, React's development double-mount —
 * would otherwise destroy the running shell and start another, which reads as
 * the terminal flashing and resetting itself.
 *
 * The PTY is destroyed only when the tab is explicitly closed, which is the
 * caller's job.
 */

// One palette for every terminal — see `lib/terminal-theme.ts` for why the
// dark slots are translucent now that the panes are glass.

type Lifecycle = { type: "exited"; code: number } | { type: "lagged"; chunks: number };

export function TerminalView({
  target,
  cwd,
  session,
  sessionId,
  lowLatency,
  run,
  ptyId,
  generation = 0,
  onOpened,
  onExit,
  onAttachFailed,
  answersFocusRequests = true,
}: {
  target: TargetRef;
  cwd?: string;
  /** The rmux session this shell belongs to, for the activity tally only. */
  sessionId?: string;
  /**
   * Whether a pane-switch should put the keyboard here.
   *
   * True for the terminal that *is* a session. False for a **companion** shell,
   * which shares its conversation's id: without this both would answer the same
   * event and whichever mounted last would win, so switching to a Claude pane
   * would land the cursor in the side shell about half the time.
   */
  answersFocusRequests?: boolean;
  /**
   * Stable name for the shell on the target.
   *
   * This is what makes a terminal persistent. `ptyId` identifies a live
   * attachment inside *this* run of the app and is gone after a restart; the
   * session name is stored, so reopening rmux reattaches to the same shell —
   * still running, scrollback intact, jobs still going.
   */
  session?: string;
  /**
   * Ask the target to minimise echo latency for this shell.
   *
   * A *request*, not a protocol — what it becomes is the target's decision, and
   * a target that cannot answer it falls back with a reason Session Settings
   * shows. Absent is off, because a low-latency transport keeps a screen rather
   * than a history and an operator who never chose it must not lose scrollback.
   */
  lowLatency?: boolean;
  /**
   * A named program to run instead of the shell — a closed set the backend
   * builds the line for (`terminal::Run`); the webview never sends a command.
   */
  run?: "codex-login";
  /** Existing PTY to reattach to. Absent means open a new one. */
  ptyId?: string;
  /**
   * Bump to force a teardown and a fresh attach — the shell pane's RELOAD.
   *
   * This is the only thing that can restart the view: the setup effect has no
   * other dependency by design, so an ordinary re-render never tears down a
   * live terminal. It is a **prop**, not an imperative handle, for two reasons:
   * the stale PTY handle is the *caller's* (it lives in the workspace store, so
   * only the caller can clear it, and clearing it is step one), and a number in
   * the dependency list is visible where the rebuild actually happens.
   *
   * **Reattach, never end.** The new attach goes out under the same `session`
   * name, which is what `rmux-agent attach` adopts; the shell on the target is
   * untouched. Nothing on this path may reach `terminal_close`, which is the
   * command that carries an `agent kill`.
   */
  generation?: number;
  /** Reports the PTY id so the caller can reattach after a remount. */
  onOpened?: (id: string) => void;
  onExit?: (code: number) => void;
  /**
   * The attach could not be made at all.
   *
   * Only the caller can clear the in-flight state behind its RELOAD, so a
   * failure has to be reported or that button stays disabled with no way back —
   * exactly the dead control the design rules forbid.
   */
  onAttachFailed?: (message: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  /** What has been typed since the last Enter — see the submit counter below. */
  const pending = useRef("");
  /** Kept so a click anywhere in the pane can hand the keyboard back. */
  const termRef = useRef<Xterm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Right-click menu for a highlighted file path — only when something is selected.
  const [selMenu, setSelMenu] = useState<MenuAt | null>(null);
  // Same reason as the Claude pane: an empty black rectangle reads as a crash.
  const [ready, setReady] = useState(false);

  // Read inside callbacks without re-creating the terminal.
  const ptyRef = useRef(ptyId);
  ptyRef.current = ptyId;
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const onAttachFailedRef = useRef(onAttachFailed);
  onAttachFailedRef.current = onAttachFailed;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // A terminal needs a backend — Tauri IPC or rmux-web (`lib/bridge.ts`). In a
    // plain browser tab there is none, and an uncaught throw inside an effect
    // unmounts the WHOLE React tree, so this says so instead of trying.
    if (!hasBackend()) {
      setError("Terminals need the rmux desktop app or rmux-web. Run `pnpm tauri dev`.");
      return;
    }

    let disposed = false;
    let terminalId: string | null = null;

    // A new generation is a fresh attach, and this pane has nothing on it until
    // the agent's replay lands. Without this the previous generation's `ready`
    // survives, so a reattach shows an empty black rectangle — which is the
    // "pane looks broken" state the loader exists to prevent, arrived at by the
    // control meant to fix it.
    setReady(false);
    // Likewise the previous generation's error: it is a statement about an attach
    // that is no longer being attempted, and leaving it on screen over a working
    // terminal is worse than having said nothing.
    setError(null);

    const xterm = new Xterm({
      theme: terminalTheme(),
      allowTransparency: true,
      // The operator's chosen mono font (ADR-003), read from the live token so
      // it reflects a preview as well as a committed value. Pushed in on the
      // appearance/theme events below, because xterm caches this at construction.
      fontFamily: readMonoStack(),
      fontSize: scaledFontSize(TERM_FONT_BASE),
      lineHeight: 1.25,
      // Rule 2: the cursor is the one thing in this design allowed to blink.
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 10_000,
      macOptionIsMeta: true,
    });

    termRef.current = xterm;
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(host);

    // Re-measure once the mono font loads — see `remeasureOnFontLoad`. The cell
    // grid is measured at construction, and during `font-display: block` that is
    // the fallback's metrics, so glyphs overlap their cells until the real face
    // is measured.
    remeasureOnFontLoad(xterm, fit, readMonoStack, () => !disposed);

    // The WebGL renderer is what makes a fast remote session feel local. It is
    // not available everywhere, so failure falls back rather than blanking.
    // Skipped entirely when the operator has turned GPU rendering off — see
    // `gpuRendering`. Loading the addon and disposing it still creates and
    // loses a WebGL context, which is worse than never loading it.
    // See `lib/gpu-renderer.ts`: also repaints after a wake, which can
      // corrupt the glyph atlas without any context-loss event.
      const gpu = loadGpuRenderer(xterm);

    // Returns a disposer: it also installs a window-level fallback for Ctrl+C
    // arriving while focus is off the terminal, which must come off with the
    // pane or every closed tab leaves a listener holding a dead xterm.
    const clipboard = attachClipboard(xterm, (t) => {
      if (sessionId) noteRemoteCopy(sessionId, t);
    });

    // Same IME path as the Claude pane — see `lib/ime-replace.ts`. A shell
    // prompt has the same problem: the letter is already on the wire, so a
    // replacement has to be expressed as erase-then-retype.
    const ime = attachImeReplace(host.querySelector("textarea")!, (data) => {
      // No `shouldSend` gate here — this *is* the committed text the gate exists
      // to wait for. Gating it would drop the very thing being sent.
      if (terminalId) void invoke("terminal_write", { id: terminalId, data: data.normalize("NFC") });
    });

    const writeOutput = outputWriter(xterm);
    const output = new Channel<ArrayBuffer>();
    output.onmessage = (chunk) => {
      // Raw bytes, not JSON — see the note in crates/rmux-app/src/terminal.rs.
      writeOutput(new Uint8Array(chunk));
      setReady(true);
    };

    const lifecycle = new Channel<Lifecycle>();
    lifecycle.onmessage = (event) => {
      if (event.type === "exited") {
        onExitRef.current?.(event.code);

        // A non-zero exit is an accident — ssh reports a broken connection as
        // 255 — and the shell behind it is still alive under the agent on the
        // target. So reattach rather than leaving a pane that looks like a
        // quiet terminal and silently swallows every keystroke.
        //
        // xterm is deliberately *not* torn down: the agent replays the session
        // backlog on reattach, and disposing here would throw away what the
        // operator is reading in order to get the same text back.
        if (event.code !== 0 && !disposed) {
          terminalId = null;
          binding = false;
          // Clearing the handle matters. It names an attachment inside the
          // connection that just died; reattaching to it fails forever.
          ptyRef.current = undefined;
          setNotice("Connection lost — reattaching…");
          // A beat first: a machine waking from sleep has an interface that is
          // up but not yet routable, so an immediate retry just burns itself.
          window.setTimeout(() => {
            if (!disposed) bind();
          }, 1200);
        }
      } else {
        // Say so rather than silently showing a terminal missing bytes.
        setNotice(`Output dropped (${event.chunks} chunks) — display may be incomplete.`);
      }
    };

    /**
     * Bind to a PTY, only once the container has a real size.
     *
     * Fitting at mount measures a container the browser has not laid out yet, so
     * xterm reports something like 12x4 and the shell is told its window is that
     * size — rendering into a space too small to read, which looks blank.
     */
    let binding = false;
    const bind = () => {
      if (binding || terminalId || disposed) return;
      binding = true;
      fit.fit();

      const existing = ptyRef.current;
      const request = existing
        ? // Reattach: the shell keeps running and its scrollback is replayed.
          invoke("terminal_attach", { id: existing, output, lifecycle }).then(() => ({
            id: existing,
          }))
        : invoke<{ id: string }>("terminal_open", {
            target,
            cwd,
            session,
            lowLatency,
            run,
            cols: xterm.cols,
            rows: xterm.rows,
            output,
            lifecycle,
          });

      void request
        .then(({ id }) => {
          if (disposed) return;
          terminalId = id;
          setNotice(null);
          if (!existing) onOpenedRef.current?.(id);
          // Match the far side to the pane we actually have.
          void invoke("terminal_resize", { id, cols: xterm.cols, rows: xterm.rows });
          // Take the keyboard on bind **only if this pane is the one meant to
          // have it** — the active session. A tab with a split binds every pane
          // it holds, and an unconditional focus here let whichever bind resolved
          // last steal the cursor: ⌘K to one pane of a split landed the keyboard
          // in its sibling. The FOCUS_EVENT handler below still routes focus to a
          // pane the operator switches to; this only self-focuses the active one.
          const active = useWorkspace.getState().activeSession;
          if (answersFocusRequests && (sessionId ? active === sessionId : active == null)) {
            xterm.focus();
          }
        })
        .catch((e) => {
          // A stale id means the PTY died while we were away. Opening a fresh one
          // beats an error for a terminal the user would just restart anyway.
          if (existing && !disposed) {
            binding = false;
            ptyRef.current = undefined;
            bind();
            return;
          }
          const message = typeof e === "string" ? e : String(e);
          setError(message);
          onAttachFailedRef.current?.(message);
        });
    };

    const onData = xterm.onData((data) => {
      // NFC for the same reason as the Claude pane: macOS hands over
      // decomposed Vietnamese, and a shell receiving a letter followed by
      // separate combining marks miscounts every column. See ClaudePanel.
      // Same IME gate as the Claude pane — see `Ime.shouldSend`.
      if (!ime.shouldSend(data)) return;
      // **A command is Enter on a line with something on it.** Counting every
      // keystroke would measure typing, and counting every Enter would count
      // the blank ones people use to clear the screen's clutter. `pending`
      // tracks what has been typed since the last submit, which is the closest
      // thing to "a command" available without reading the far side's history.
      if (data === "\r" || data === "\n") {
        if (sessionId && pending.current.trim()) record(sessionId, "commands");
        pending.current = "";
      } else if (data === "\x7f") {
        pending.current = pending.current.slice(0, -1);
      } else if (!data.startsWith("\x1b")) {
        pending.current += data;
      }
      if (terminalId) void invoke("terminal_write", { id: terminalId, data: data.normalize("NFC") });
    });

    // Same settling as the Claude pane: the local grid follows the window on
    // every callback, the far side hears about it once.
    const settle = settleResize(
      () => fit.fit(),
      () => {
        if (terminalId) {
          void invoke("terminal_resize", { id: terminalId, cols: xterm.cols, rows: xterm.rows });
        }
      },
    );

    const observer = new ResizeObserver(() => {
      // A hidden pane measures 0x0; fitting to that would tell the far side the
      // window collapsed and make full-screen programs redraw at 1x1.
      if (host.clientWidth === 0 || host.clientHeight === 0) return;

      if (!terminalId) {
        bind();
        return;
      }
      settle.observe();
    });
    observer.observe(host);

    // **Refit when the interface scale changes, not only when the pane
    // resizes.** The `ResizeObserver` above is the normal path, but it bails on
    // a zero-sized host — correct while a pane is hidden — and an appearance
    // change arriving from the *Settings window* does not necessarily move this
    // element in a way that fires it. The terminal was then left at the cell
    // grid it had computed earlier: content filling part of the pane, the rest
    // empty, and nudging any slider "fixed" it because that finally produced a
    // resize. A window that has to be jiggled to look right is the definition
    // of not responsive.
    const refit = () => {
      if (host.clientWidth === 0 || host.clientHeight === 0) return;
      fit.fit();
      if (terminalId) {
        void invoke("terminal_resize", { id: terminalId, cols: xterm.cols, rows: xterm.rows });
      }
    };
    // Two frames: the first lets the zoom land, the second lets layout settle
    // before xterm measures a cell.
    const onAppearance = (event: StorageEvent) => {
      if (event.key && event.key !== "rmux.appearance") return;
      // The palette is derived from the live design tokens, so a colour chosen
      // in Settings has to be pushed into xterm — it does not re-read CSS on
      // its own. Without this the terminals keep the colours they were born
      // with, which is the whole complaint being fixed. Same story for the mono
      // font (ADR-003): the token changed, but xterm cached the family.
      xterm.options.theme = terminalTheme();
      xterm.options.fontFamily = readMonoStack();
      xterm.options.fontSize = scaledFontSize(TERM_FONT_BASE);
      requestAnimationFrame(() => requestAnimationFrame(refit));
    };
    // Switching the ANSI theme *or the font* fires this in *this* document (a
    // `storage` event only reaches other windows; `applyFonts` dispatches it for
    // the live preview). Same push as above: xterm caches palette and font and
    // does not watch CSS.
    const onTheme = () => {
      xterm.options.theme = terminalTheme();
      xterm.options.fontFamily = readMonoStack();
      xterm.options.fontSize = scaledFontSize(TERM_FONT_BASE);
      requestAnimationFrame(() => requestAnimationFrame(refit));
    };
    window.addEventListener("storage", onAppearance);
    window.addEventListener("resize", refit);
    window.addEventListener("rmux-theme", onTheme);


    // A container that is already sized emits no resize event, so kick it off.
    if (host.clientWidth > 0 && host.clientHeight > 0) bind();

    return () => {
      disposed = true;
      observer.disconnect();
      clipboard();
      ime.dispose();
      settle.dispose();
      window.removeEventListener("storage", onAppearance);
      window.removeEventListener("resize", refit);
      window.removeEventListener("rmux-theme", onTheme);
      onData.dispose();
      termRef.current = null;
      gpu();
      xterm.dispose();
      // The PTY is deliberately left running. This view may be remounting, and
      // killing the shell here is what made the terminal flash and reset. It is
      // destroyed only when the tab is closed.
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generation]);

  /**
   * Take the keyboard when a pane switch lands here.
   *
   * The mousedown handler below does this for a click; this does it for the
   * keyboard, which otherwise moved the focus ring and left the cursor behind.
   * Two frames of grace, because a tile may still be laying out when the event
   * arrives and `focus()` on a hidden element does nothing.
   */
  useEffect(() => {
    if (!answersFocusRequests || !sessionId) return;
    const onFocus = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId: string }>).detail;
      if (detail?.sessionId !== sessionId) return;
      requestAnimationFrame(() => requestAnimationFrame(() => termRef.current?.focus()));
    };
    window.addEventListener(FOCUS_EVENT, onFocus);
    // The same terminal answers a literal prefix sent from outside any
    // terminal (`prefix-runtime.ts`) — through `input`, so it takes onData's
    // path to the pty like a typed key.
    const unregister = registerPrefixTarget(sessionId, (d) => termRef.current?.input(d, true));
    // …and is the source of this session's selection, for the open/download
    // actions on a highlighted file path (`terminal-selection.ts`).
    const unregisterSelection = registerTerminalSelection(sessionId, () => termRef.current?.getSelection() ?? "");
    return () => {
      window.removeEventListener(FOCUS_EVENT, onFocus);
      unregister();
      unregisterSelection();
    };
  }, [answersFocusRequests, sessionId]);

  return (
    <div
      className="relative h-full w-full"
      // Same reason as the Claude pane: focus lost to a control elsewhere never
      // came back, and Space then scrolls xterm's viewport instead of reaching
      // the shell.
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest("button, a, input, textarea, select")) return;
        termRef.current?.focus();
      }}
      // A right-click on a highlighted path offers open/download; with nothing
      // selected the native menu (copy/paste) is left alone.
      onContextMenu={(e) => {
        if (!sessionId || !termRef.current?.getSelection().trim()) return;
        e.preventDefault();
        setSelMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div ref={hostRef} className="h-full w-full" />

      {selMenu && sessionId && (
        <SelectionContextMenu sessionId={sessionId} at={selMenu} onClose={() => setSelMenu(null)} />
      )}

      {!ready && !error && (
        <div
            className="absolute inset-0"
            // The *loader* only — the terminal's own transparency is settled in
            // `signal-room.css`, by overriding the opaque `.xterm-viewport`
            // xterm ships. Tinted rather than solid so this covers the panel
            // consistently with it while the shell is opening.
            style={{
              background: "color-mix(in srgb, var(--app-panel) var(--panel-tint, 64%), transparent)",
            }}
          >
          <PanelLoader
            phase={generation > 0 ? "REATTACHING" : "OPENING SHELL"}
            detail={target.host ?? "local"}
            hint={
              generation > 0
                ? "Your shell is still running on the target — this reattaches to it and replays its scrollback."
                : "First connection to a host also installs the session agent, so this shell survives rmux closing."
            }
          />
        </div>
      )}

      {notice && (
        <p role="status" className="micro absolute bottom-1 right-2" style={{ color: "var(--warn)" }}>
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="data absolute inset-x-0 top-0 p-3 text-[11px]"
          style={{ color: "rgb(var(--primary))" }}
        >
          {error}
        </p>
      )}
    </div>
  );
}
