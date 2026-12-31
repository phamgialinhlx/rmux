import { isTauri } from "../lib/bridge";
import { label as chordLabel, readBindings } from "../lib/shortcuts";
import {
  copySelection,
  downloadSelectionAndOpen,
  openSelectionInFiles,
} from "../lib/terminal-selection";
import { MenuDivider, MenuItem, MenuSurface, type MenuAt } from "./Menu";

/**
 * Right-click menu for a file path highlighted in a terminal or Claude pane.
 *
 * Shown by `Terminal.tsx` / `ClaudePanel.tsx` only when there *is* a selection,
 * so a right-click on empty terminal still gets the native menu. The same two
 * actions the ⌘⇧E / ⌘⇧O chords run, with each binding shown as a hint so the
 * keyboard route is discoverable from the menu.
 *
 * **Download is desktop-only.** The download command copies the file to *this
 * machine's* Downloads, which on the web is the server, not the device in the
 * operator's hand — and the byte-transfer command is `Web::No` for exactly that
 * reason. So the item is hidden on the web rather than offered and then failing;
 * open-in-files is the whole menu there.
 */
export function SelectionContextMenu({
  sessionId,
  at,
  onClose,
}: {
  sessionId: string;
  at: MenuAt;
  onClose: () => void;
}) {
  const bindings = readBindings();
  const hint = (id: "file.openSelected" | "file.downloadSelected") =>
    bindings[id] ? chordLabel(bindings[id]) : undefined;
  const run = (fn: () => void | Promise<void>) => {
    void fn();
    onClose();
  };

  return (
    <MenuSurface at={at} onClose={onClose} minWidth={180}>
      <MenuItem
        label="Open in files"
        hint={hint("file.openSelected")}
        onClick={() => run(() => openSelectionInFiles(sessionId))}
      />
      {isTauri() && (
        <MenuItem
          label="Download & open"
          hint={hint("file.downloadSelected")}
          onClick={() => run(() => downloadSelectionAndOpen(sessionId))}
        />
      )}
      <MenuDivider />
      <MenuItem label="Copy" onClick={() => run(() => copySelection(sessionId))} />
    </MenuSurface>
  );
}
