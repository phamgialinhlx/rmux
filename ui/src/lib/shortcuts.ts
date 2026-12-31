/**
 * Keyboard shortcuts — the model, the storage, and the matching.
 *
 * ## The governing constraint: a terminal wants every key
 *
 * rmux is mostly two full-screen programs that read raw keystrokes. Anything
 * this file swallows is a key that never reaches a shell or Claude, and the
 * failure is silent and maddening — you press something, the far side does
 * nothing, and there is no message anywhere saying why. So:
 *
 *  - **A binding without a modifier is refused.** Not discouraged: refused, at
 *    the point of binding, with a reason. A bare `f` would make the letter f
 *    unusable in vim.
 *  - **Shift alone does not count as a modifier**, because `Shift+a` is just
 *    `A` and stealing capitals is the same bug wearing a hat.
 *  - **Nothing fires while a text field has focus.** Not the terminal — xterm's
 *    hidden textarea *is* a text field, and exempting it would give back every
 *    key we just took. The rule is narrower: a shortcut is skipped when the
 *    focused element is an ordinary `input`, `textarea` or `contenteditable`
 *    that is **not** xterm's. Typing a session name must not switch panes;
 *    pressing ⌘2 in a terminal must.
 *
 * ## Why bindings are stored as strings
 *
 * `"Mod+Alt+ArrowLeft"` rather than a parsed record: it is what a person would
 * write, it survives `JSON.parse` without a schema, and an unknown one is
 * inert rather than a crash. `Mod` means ⌘ on macOS and Ctrl elsewhere, so one
 * *spelling* covers both platforms at every call site.
 *
 * ## `Mod` unifies the modifier, not its consequence — and the defaults differ
 *
 * One default set was assumed to follow from that, and it does not. ⌘ is free in
 * a terminal: xterm encodes nothing for a ⌘ chord, which is why `useShortcuts`
 * can listen in the bubble phase and say "the terminal acts first, we only take
 * what it does not use". Off macOS `Mod` is **Ctrl**, and Ctrl chords are
 * precisely the ones a terminal claims. `preventDefault` on the bubble is far
 * too late — xterm wrote to the pty from its own handler frames earlier — so a
 * colliding default does not lose, it fires **both**.
 *
 * Measured against a real xterm (`shortcut-terminal-check.ts`), eight of the ten
 * macOS defaults put bytes on the wire when `Mod` is Ctrl:
 *
 *     Mod+3              → \e          ESC — cancels Claude's prompt
 *     Mod+4              → \x1c        FS — the quit character, SIGQUIT
 *     Mod+T              → \x14        ^T
 *     Mod+P              → \x10        ^P — previous command in every shell
 *     Mod+Alt+Arrow ×4   → \e[1;7A..D
 *
 * So the defaults are per-platform. Off macOS they are `Mod+Shift+…`, which is
 * the Windows/Linux terminal convention (Windows Terminal, VS Code, GNOME
 * Terminal) for exactly this reason — measured free, all of it.
 *
 * **The grid moves on letters off macOS, not arrows.** There is no free arrow
 * chord at all: xterm encodes every modifier combination of an arrow key
 * (`\e[1;3D` `\e[1;4D` `\e[1;6D` `\e[1;7D` were all measured taken). `H/J/K/L`
 * is the one directional set a terminal user already reads as a direction.
 */

export type ActionId =
  | "view.claude"
  | "view.files"
  | "view.transcript"
  | "view.jira"
  | "view.git"
  | "session.terminal"
  | "pane.left"
  | "pane.right"
  | "pane.up"
  | "pane.down"
  | "pane.splitRight"
  | "pane.splitDown"
  | "pane.close"
  | "pane.zoom"
  | "tab.new"
  | "tab.next"
  | "tab.prev"
  | "progress"
  | "quickSwitch"
  | "quickOpen"
  | "tile.openBeside"
  | "tile.close"
  | "sidebar.left"
  | "sidebar.right"
  | "file.openSelected"
  | "file.downloadSelected";

export type Action = { id: ActionId; label: string; hint: string };

/**
 * Every action, in the order the settings list shows them.
 *
 * Grouped by what they do rather than alphabetically — someone rebinding "move
 * around the grid" wants the four arrows together, and an alphabetical list
 * puts `pane.down` three rows from `pane.up`.
 */
export const ACTIONS: readonly Action[] = [
  { id: "view.claude", label: "Claude", hint: "Back to the conversation" },
  { id: "view.files", label: "Files", hint: "The file browser for this session's project" },
  { id: "view.transcript", label: "Transcript", hint: "The conversation as text" },
  { id: "view.jira", label: "Jira", hint: "This session's board" },
  { id: "view.git", label: "Git", hint: "What changed in this project" },
  { id: "session.terminal", label: "Terminal", hint: "A shell on this session's machine" },
  { id: "pane.left", label: "Pane left", hint: "Move the focus to the pane on the left" },
  { id: "pane.right", label: "Pane right", hint: "Move the focus to the pane on the right" },
  { id: "pane.up", label: "Pane up", hint: "Move the focus to the pane above" },
  { id: "pane.down", label: "Pane down", hint: "Move the focus to the pane below" },
  { id: "pane.splitRight", label: "Split right", hint: "A new terminal beside the focused pane" },
  { id: "pane.splitDown", label: "Split down", hint: "A new terminal below the focused pane" },
  { id: "pane.close", label: "Close pane", hint: "Close the focused pane — asks first, and ends its session" },
  { id: "pane.zoom", label: "Zoom pane", hint: "The focused pane fills the tab, or goes back" },
  { id: "tab.new", label: "New tab", hint: "A new tab with a terminal in this project" },
  { id: "tab.next", label: "Next tab", hint: "The tab to the right, wrapping" },
  { id: "tab.prev", label: "Previous tab", hint: "The tab to the left, wrapping" },
  { id: "progress", label: "Progress", hint: "Open or close the Progress page" },
  { id: "tile.openBeside", label: "Project beside", hint: "Open the next project not on screen in a tile beside this one" },
  { id: "tile.close", label: "Close tile", hint: "Take this project off the screen — its sessions keep running" },
  { id: "sidebar.left", label: "Servers sidebar", hint: "Hide or show the left sidebar — hidden means gone, the panes take the width" },
  { id: "sidebar.right", label: "Instruments sidebar", hint: "Hide or show the right sidebar — hidden instruments stop running" },
  { id: "quickSwitch", label: "Go to…", hint: "Search every session and project and jump to it (in the editor, Monaco keeps this chord)" },
  { id: "quickOpen", label: "Open file…", hint: "Fuzzy-find a file in this project and open it — works from inside the editor too" },
  { id: "file.openSelected", label: "Open highlighted path", hint: "Open the file path highlighted in a terminal in the files browser, and focus it" },
  { id: "file.downloadSelected", label: "Download highlighted path", hint: "Download the highlighted file path to this machine and open it with its default app" },
];

const KEY = "rmux.shortcuts";

export type Bindings = Record<ActionId, string>;

export const isMac = (): boolean =>
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);

/**
 * The macOS defaults, chosen around what is already taken *there*.
 *
 * `Mod+1..4` for views because the numbers are free in both a shell and
 * Claude's TUI, and because "the first tab" is what a number key means
 * everywhere else.
 *
 * **`Mod+Shift+Arrow` for the grid**, not plain `Mod+Arrow`: ⌘← and ⌘→ are
 * line-start and line-end in every macOS text field, including the composer this
 * app is full of. Shift rather than Alt because ⌥ chords are the ones a shell
 * uses for word movement, and because ⌘⇧← is the shape people already know from
 * every tiling window manager.
 *
 * Measured, not assumed — `shortcut-terminal-check.ts` prints the survey:
 *
 * ```text
 * Mod+Shift+   Left=free       Right=free       Up=free  Down=free
 * Ctrl+Shift+  Left="\e[1;6D"  Right="\e[1;6C"  …        ← taken
 * ```
 *
 * Which is exactly why the non-mac set below cannot use the same chord: there
 * `Mod` **is** Ctrl.
 *
 * Deliberately avoided: ⌘W, ⌘Q, ⌘N, ⌘M — macOS binds those in the app menu, so
 * a shortcut here would either lose or, worse, win and close the window.
 */
const MAC_DEFAULTS: Record<ActionId, string> = {
  "view.claude": "Mod+1",
  "view.files": "Mod+2",
  "view.transcript": "Mod+3",
  "view.jira": "Mod+4",
  "view.git": "Mod+5",
  "session.terminal": "Mod+T",
  "pane.left": "Mod+Shift+ArrowLeft",
  "pane.right": "Mod+Shift+ArrowRight",
  "pane.up": "Mod+Shift+ArrowUp",
  "pane.down": "Mod+Shift+ArrowDown",
  // The split tree. ⌘D / ⌘⇧D is the iTerm and VS Code pair, so it is the one a
  // Mac terminal user already has in their hands. ⌘⇧W, not ⌘W — ⌘W closes the
  // window from the app menu. ⌘⇧X, not ⌘⇧Z — ⌘⇧Z is Redo in every text field.
  // Tabs on letters, not ⌘⇧[ ]: `accelOf` reads `e.key`, and Shift turns `]`
  // into `}` on one layout and something else on the next — U and I sit side by
  // side, previous on the left.
  "pane.splitRight": "Mod+D",
  "pane.splitDown": "Mod+Shift+D",
  "pane.close": "Mod+Shift+W",
  "pane.zoom": "Mod+Shift+X",
  "tab.new": "Mod+Shift+N",
  "tab.next": "Mod+Shift+I",
  "tab.prev": "Mod+Shift+U",
  // ⌘P is quick open, as in every editor a Mac developer already uses (Zed,
  // VS Code, Sublime). Progress moved off it to ⌘⇧Y — Y for "your day", and
  // free of both the app menu and Monaco. ⌘ encodes nothing in xterm.
  progress: "Mod+Shift+Y",
  quickOpen: "Mod+P",
  // ⌘K is the Spotlight/Slack/VS Code "go to" chord. With Monaco focused it
  // stays Monaco's chord prefix: `match` skips a text-field target.
  quickSwitch: "Mod+K",
  // The project grid. B for "beside"; Backspace for taking a tile away, because
  // ⌘⇧Q is the system's Log Out and ⌘⇧W is already the pane close. ⌘ encodes
  // nothing in xterm, so both are free of the terminal.
  "tile.openBeside": "Mod+Shift+B",
  "tile.close": "Mod+Shift+Backspace",
  // ⌘B is VS Code's sidebar toggle. Its secondary-sidebar twin ⌥⌘B is not
  // used: any Alt chord is one `reachesTerminal` cannot clear (⌥ is meta to
  // xterm, unmeasured under ⌘), and on macOS ⌥ turns the B into `∫` before
  // `accelOf` sees it. ⌘⇧B is already "project beside", so the right sidebar
  // is ⌘⇧R — R for right. None is in the app menu and Monaco binds none.
  "sidebar.left": "Mod+B",
  "sidebar.right": "Mod+Shift+R",
  // Act on a file path highlighted in a terminal. ⌘⇧E is VS Code's "focus the
  // Explorer" and ⌘⇧O its "go to file" — both free of the app menu, Monaco and
  // xterm (⌘ encodes nothing). E opens it in rmux's files browser; O downloads
  // and opens it with the OS app.
  "file.openSelected": "Mod+Shift+E",
  "file.downloadSelected": "Mod+Shift+O",
};

/**
 * Everywhere `Mod` is Ctrl — so every chord here was measured free of the
 * terminal, and none of the macOS set is.
 *
 * `Mod+Shift+…` throughout: it is what Windows Terminal, VS Code and GNOME
 * Terminal use, for this exact reason. The digits keep their macOS meaning
 * (1–4 are still the four views) so the two platforms differ by one modifier
 * rather than by a different vocabulary.
 *
 * The grid moves on `H/J/K/L` because **no arrow chord is free** — see the
 * module note. Reading them as left/down/up/right is a stretch for anyone who
 * has never used vim, which is why the settings list spells every binding out;
 * an arrow that also jumps a word in the shell underneath is worse.
 */
const TERMINAL_SAFE_DEFAULTS: Record<ActionId, string> = {
  "view.claude": "Mod+Shift+1",
  "view.files": "Mod+Shift+2",
  "view.transcript": "Mod+Shift+3",
  "view.jira": "Mod+Shift+4",
  "view.git": "Mod+Shift+5",
  "session.terminal": "Mod+Shift+T",
  "pane.left": "Mod+Shift+H",
  "pane.right": "Mod+Shift+L",
  "pane.up": "Mod+Shift+K",
  "pane.down": "Mod+Shift+J",
  // Ctrl+Shift+E / Ctrl+Shift+O is Terminator's split pair (side by side /
  // stacked), and Ctrl+Shift+W and Ctrl+Shift+X its close and zoom — the
  // nearest thing Linux has to a convention, and all Ctrl+Shift+letter, which
  // the module note shows is the shape xterm leaves alone. ⌘D's twin is not
  // available: Ctrl+Shift+D would leave split-down with no matching letter.
  "pane.splitRight": "Mod+Shift+E",
  "pane.splitDown": "Mod+Shift+O",
  "pane.close": "Mod+Shift+W",
  "pane.zoom": "Mod+Shift+X",
  "tab.new": "Mod+Shift+N",
  "tab.next": "Mod+Shift+I",
  "tab.prev": "Mod+Shift+U",
  // Ctrl+P is the shell's previous-command key, so quick open cannot have it
  // here. Ctrl+Shift+P is the letter-plus-Shift shape xterm leaves alone
  // (measured free in `shortcut-terminal-check.ts`), and keeps "P opens a
  // file" on both platforms. Progress moves to Ctrl+Shift+Y with it.
  progress: "Mod+Shift+Y",
  quickOpen: "Mod+Shift+P",
  // G for "go to", herdr's prefix letter for the same thing. Not
  // Ctrl+Shift+K — that is pane.up here — and not Ctrl+Shift+C/V, which are
  // copy and paste in every Linux terminal. Measured free of xterm.
  quickSwitch: "Mod+Shift+G",
  // Ctrl+Shift+letter is the shape xterm leaves alone. Not the macOS
  // Backspace: xterm sends `\b` for Ctrl+Backspace whatever Shift says. Not
  // Ctrl+Shift+V — that is paste in every Linux terminal.
  "tile.openBeside": "Mod+Shift+B",
  "tile.close": "Mod+Shift+Q",
  // VS Code's Ctrl+B / Ctrl+Alt+B are both terminal bytes here (`\x02` is the
  // prefix key itself). Ctrl+Shift+B is "project beside", and Ctrl+Shift+R is
  // a hard reload in WebView2, so the pair sits on S and the key to its right
  // — the left sidebar on the left key. Both are the Ctrl+Shift+letter shape
  // xterm leaves alone (`reachesTerminal`, and the real-xterm survey in
  // `shortcut-terminal-check.ts`).
  // E and O are split-right / split-down here, so the file actions take the
  // next free Ctrl+Shift+letter pair — A and D, both measured free of xterm.
  "file.openSelected": "Mod+Shift+A",
  "file.downloadSelected": "Mod+Shift+D",
  "sidebar.left": "Mod+Shift+S",
  "sidebar.right": "Mod+Shift+D",
};

/** Progress's default before quick open took it — see `readBindings`. */
const LEGACY_PROGRESS = isMac() ? "Mod+P" : "Mod+Shift+P";

/**
 * Resolved once at load: the platform cannot change under a running window, and
 * a function here would mean every call site re-deciding.
 */
export const DEFAULTS: Record<ActionId, string> = isMac()
  ? MAC_DEFAULTS
  : TERMINAL_SAFE_DEFAULTS;

/**
 * The canonical form of a key combination.
 *
 * Order is fixed (`Mod`, `Ctrl`, `Alt`, `Shift`, key) so that two spellings of
 * the same chord compare equal — otherwise "Alt+Mod+K" and "Mod+Alt+K" would be
 * two different bindings that fire on the same keystroke, and the conflict
 * detector would swear they were fine.
 */
export function normalise(binding: string): string {
  const parts = binding
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return "";
  const key = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1).map((m) => m.toLowerCase()));
  const out: string[] = [];
  if (mods.has("mod") || mods.has("cmd") || mods.has("meta")) out.push("Mod");
  if (mods.has("ctrl") || mods.has("control")) out.push("Ctrl");
  if (mods.has("alt") || mods.has("option")) out.push("Alt");
  if (mods.has("shift")) out.push("Shift");
  // Single characters are upper-cased so `k` and `K` are one binding; named
  // keys (`ArrowLeft`, `Enter`) keep their spelling.
  out.push(key.length === 1 ? key.toUpperCase() : key);
  return out.join("+");
}

/** The chord a keyboard event represents, in the same canonical form. */
export function accelOf(e: KeyboardEvent): string {
  const out: string[] = [];
  const mod = isMac() ? e.metaKey : e.ctrlKey;
  if (mod) out.push("Mod");
  // On macOS Ctrl is its own modifier; elsewhere Ctrl *is* Mod and must not be
  // counted twice, or every Mod binding would need a phantom Ctrl to match.
  if (e.ctrlKey && isMac()) out.push("Ctrl");
  if (e.altKey) out.push("Alt");
  if (e.shiftKey) out.push("Shift");
  const key = e.key;
  out.push(key.length === 1 ? key.toUpperCase() : key);
  return out.join("+");
}

/** Whether a chord carries a real modifier. Shift alone is not one. */
export function hasModifier(binding: string): boolean {
  const norm = normalise(binding);
  return /(^|\+)(Mod|Ctrl|Alt)\+/.test(norm);
}

/**
 * Keys xterm encodes under *any* modifier combination.
 *
 * Arrows and the navigation cluster are sent as `CSI 1 ; <mods> <letter>`, so
 * unlike a letter there is no modifier that frees them — measured, `Alt+←`,
 * `Alt+Shift+←`, `Ctrl+Shift+←` and `Ctrl+Alt+←` all put bytes on the wire.
 */
const ALWAYS_ENCODED = new Set([
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "Home", "End", "PageUp", "PageDown", "Insert", "Delete",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  // Measured, and the reason `Shift` is not a blanket escape hatch:
  // `Ctrl+Shift+Enter` still sends `\r` and `Ctrl+Shift+Tab` still sends
  // `\e[Z`. Shift lifts a *letter* out of the control-code table; it does
  // nothing for a key that has its own encoding.
  "Enter", "Tab", "Escape", "Backspace", " ",
]);

/**
 * Keys that type **even under ⌘**, where everything else is suppressed.
 *
 * The macOS defaults rest on "xterm encodes nothing for a ⌘ chord", and that is
 * true of every *modifier-encoded* key — measured, ⌘⇧← and ⌘⌥← both put nothing
 * on the wire, while ⇧← sends `\e[1;2D`. It is **not** true of a key that is a
 * character in its own right: ⌘ does not stop Enter being Enter.
 *
 * Measured on a real xterm:
 *
 * ```text
 * Mod+        Enter="\r"  Tab="\t"    Escape="\e"  Backspace=free  Space=free
 * Mod+Shift+  Enter="\r"  Tab="\e[Z"  Escape="\e"  Backspace=free  Space=free
 * ```
 *
 * Backspace and Space are deliberately absent — ⌘ does suppress those.
 */
const TYPES_UNDER_CMD = new Set(["Enter", "Tab", "Escape"]);

/** Ctrl+<digit> that maps to a control code. `Ctrl+1`, `Ctrl+9` and `Ctrl+0` do not. */
const CTRL_DIGITS = new Set(["2", "3", "4", "5", "6", "7", "8"]);

/**
 * Would this chord *also* be delivered to the terminal?
 *
 * The silent-failure guard for the rebind form. A binding that collides does not
 * merely lose to the terminal — `useShortcuts` listens on the bubble, by which
 * point xterm has already written to the pty, so **both** happen: `Ctrl+P`
 * recalls the previous command *and* opens Progress. Nothing on screen would say
 * so, which is exactly the class of failure this module exists to prevent.
 *
 * Conservative by construction: anything not known to be free is reported as
 * taken. A false warning costs a chord; a false all-clear costs a key in every
 * terminal, permanently. `shortcut-terminal-check.ts` asserts this agrees with a
 * real xterm across a grid of chords, so the two cannot drift apart quietly.
 */
export function reachesTerminal(binding: string): boolean {
  const parts = normalise(binding).split("+");
  const key = parts.pop() ?? "";
  if (!key) return false;
  const mods = new Set(parts);

  // A character key types whatever is held down with it, so this is decided
  // before any modifier is considered. Putting it after the gate below is what
  // made the model claim ⌘⏎ was free while a real xterm sent `\r`.
  if (TYPES_UNDER_CMD.has(key)) return true;

  const mac = isMac();
  // ⌘ is not a terminal modifier — xterm encodes nothing for it. That is the
  // whole reason the macOS defaults can use bare `Mod`.
  const ctrl = mods.has("Ctrl") || (!mac && mods.has("Mod"));
  const alt = mods.has("Alt");
  // Checked *before* the key, so a ⌘-only chord stays free whatever it is held
  // with. This gate is why the macOS defaults can use bare `Mod` at all.
  if (!ctrl && !alt) return false;

  if (ALWAYS_ENCODED.has(key)) return true;
  // Alt is meta: xterm prefixes ESC and sends the key through.
  if (alt) return true;

  // Ctrl only. Shift lifts a letter or digit clear of the control-code table —
  // which is why `Ctrl+Shift+…` is the terminal convention on these platforms.
  if (mods.has("Shift")) return false;
  if (key.length === 1) {
    if (/[a-z]/i.test(key)) return true;
    if (CTRL_DIGITS.has(key)) return true;
    return ["[", "]", "\\", "^", "_", "/"].includes(key);
  }
  // Anything unrecognised: assume taken, per the conservative rule above.
  return true;
}

/** Human spelling for a label: `⌘⌥←` on macOS, `Ctrl+Alt+Left` elsewhere. */
export function label(binding: string): string {
  const norm = normalise(binding);
  if (!norm) return "—";
  const parts = norm.split("+");
  const key = parts.pop()!;
  const pretty = key
    .replace(/^Arrow/, "")
    .replace(/^Escape$/, "Esc")
    .replace(/^ $/, "Space");
  if (!isMac()) {
    return [...parts.map((p) => (p === "Mod" ? "Ctrl" : p)), pretty].join("+");
  }
  const glyph: Record<string, string> = { Mod: "⌘", Ctrl: "⌃", Alt: "⌥", Shift: "⇧" };
  const arrow: Record<string, string> = { Left: "←", Right: "→", Up: "↑", Down: "↓" };
  return parts.map((p) => glyph[p] ?? p).join("") + (arrow[pretty] ?? pretty);
}

export function readBindings(): Bindings {
  const out = { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return out;
    const stored = JSON.parse(raw) as Partial<Record<ActionId, string>>;
    // Quick open took Progress's old chord. A map saved before it existed holds
    // Progress on that chord explicitly, which would make the two collide and
    // leave quick open unreachable — so an untouched old default moves along.
    if (stored.quickOpen === undefined && stored.progress && normalise(stored.progress) === normalise(LEGACY_PROGRESS)) {
      delete stored.progress;
    }
    for (const action of ACTIONS) {
      const value = stored[action.id];
      // An action added in a later version is absent from an older stored map,
      // and must fall back to its default rather than becoming unbound — the
      // same reconciliation the widget rail does.
      if (typeof value === "string") out[action.id] = normalise(value);
    }
  } catch {
    /* a corrupt map is not worth losing every shortcut over */
  }
  return out;
}

export function writeBindings(bindings: Bindings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(bindings));
    window.dispatchEvent(new CustomEvent("rmux:shortcuts-changed"));
  } catch {
    /* a full localStorage must not break rebinding */
  }
}

/**
 * Actions sharing a chord.
 *
 * Returned rather than prevented, because the moment *during* a rebind when two
 * actions collide is normal — you have set the new one and not yet moved the
 * old. The settings list marks them; it does not refuse to save. A shortcut
 * that silently does one of two things is the thing to avoid, and saying so is
 * enough.
 */
export function conflicts(bindings: Bindings): ActionId[][] {
  const byChord = new Map<string, ActionId[]>();
  for (const action of ACTIONS) {
    const chord = normalise(bindings[action.id] ?? "");
    if (!chord) continue;
    byChord.set(chord, [...(byChord.get(chord) ?? []), action.id]);
  }
  return [...byChord.values()].filter((ids) => ids.length > 1);
}

/**
 * Whether a keystroke should be ignored because the operator is typing.
 *
 * xterm's textarea is explicitly *not* an exemption — it holds focus the whole
 * time a terminal is in use, so treating it as "typing" would disable every
 * shortcut in the app's main view.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(".xterm")) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Actions that still fire with the code editor focused.
 *
 * Monaco's input is a textarea, so the typing rule would otherwise swallow
 * them — and jumping from one file to the next is exactly what you do *from*
 * the editor. Monaco binds nothing to ⌘P / Ctrl+Shift+P in this build (its
 * command palette is F1), so nothing of Monaco's is taken. Only Monaco is
 * exempt: a rename field or the composer still keeps every key.
 */
const EDITOR_SAFE: ReadonlySet<ActionId> = new Set<ActionId>(["quickOpen"]);

const inCodeEditor = (target: EventTarget | null) =>
  target instanceof HTMLElement && !!target.closest(".monaco-editor");

/** The action a keystroke triggers, or null. */
export function match(e: KeyboardEvent, bindings: Bindings): ActionId | null {
  const typing = isTypingTarget(e.target);
  if (typing && !inCodeEditor(e.target)) return null;
  const chord = accelOf(e);
  for (const action of ACTIONS) {
    if (normalise(bindings[action.id] ?? "") === chord) {
      if (typing && !EDITOR_SAFE.has(action.id)) return null;
      return action.id;
    }
  }
  return null;
}

/**
 * Ask a session's pane to change view.
 *
 * An event rather than store state, because which sub-view a pane is showing is
 * *ephemeral* — it should not survive a restart, and putting it in the
 * persisted workspace would restore everyone into a transcript they closed
 * days ago. The pane owns the state; this is a request to it.
 */
export const VIEW_EVENT = "rmux:set-view";

export type ViewName = "claude" | "files" | "transcript" | "jira" | "git";

export function requestView(sessionId: string, view: ViewName): void {
  window.dispatchEvent(new CustomEvent(VIEW_EVENT, { detail: { sessionId, view } }));
}

/**
 * Ask a session's terminal to take the keyboard.
 *
 * Moving between tiles used to change only *state* — the focus ring moved, the
 * rail followed, and the keyboard stayed wherever it was. So you could switch to
 * a pane, start typing, and watch the characters go to the pane you had just
 * left. Reported as switching the focus but not the cursor.
 *
 * Addressed by session id and dispatched on `window`, the same shape as
 * `VIEW_EVENT`, and for the same reason: the terminal that must take focus is
 * mounted inside a pane this code cannot reach, and a ref threaded up through
 * the deck would have to be kept in step with every layout change. A pane that
 * is not the addressee ignores it — which is also what stops one chord focusing
 * sixteen terminals in a 4x4.
 *
 * A tile holding files, a host, or nothing has no terminal and simply does not
 * answer. That is correct: there is nothing there to type into.
 */
export const FOCUS_EVENT = "rmux:focus-terminal";

export function requestTerminalFocus(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: { sessionId } }));
}

/**
 * Ask the deck to confirm closing something. An event, like `VIEW_EVENT`,
 * because the confirmation is UI the deck owns and the keyboard handler cannot
 * reach — and because a close that ends a session must never skip it.
 * `leafId` absent means the whole tab.
 */
export const CLOSE_EVENT = "rmux:confirm-close";
export type CloseRequest = { projectId: string; tabId: string; leafId?: string };
export function requestClose(detail: CloseRequest): void {
  window.dispatchEvent(new CustomEvent(CLOSE_EVENT, { detail }));
}

