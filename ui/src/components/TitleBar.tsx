import { useSetting } from "../lib/settings-file";
import { SETTINGS } from "../lib/settings-registry";

/**
 * The window's drag handle.
 *
 * The window is `transparent` with `titleBarStyle: "Overlay"` and a hidden title,
 * which is what lets the desktop show through the glass — but it also means the
 * OS gives us no title bar to grab. Without an element carrying
 * `data-tauri-drag-region`, the window cannot be moved at all.
 *
 * Two details are easy to get wrong and both produce a window that silently
 * refuses to move:
 *
 * 1. `plugin:window|start_dragging` is a **plugin** command, so it is always
 *    ACL-checked. `core:default` does *not* include it — it must be granted
 *    explicitly in `capabilities/default.json`. A missing grant rejects the call
 *    with no visible error. `tests/window_drag.rs` guards this.
 * 2. A **bare** `data-tauri-drag-region` only drags on *direct* clicks on that
 *    exact element, so any child (a label, an icon) becomes a dead spot. `"deep"`
 *    makes the whole subtree draggable, which is what a title bar wants.
 *    Genuinely clickable children (buttons, links, inputs) still block dragging
 *    automatically, so they keep working without extra markup.
 *
 * The band clears the macOS traffic lights (left padding) and stays a usable drag
 * target. It was 56px, which read as a lot of empty space above the tabs; it is now
 * 34px to match Zed's title bar (`platform_title_bar_height` = `max(1.75rem, 34px)`,
 * which lands on 34 at its default UI font). rmux sizes chrome in fixed pixels under
 * `zoom` rather than in rem, so the flat floor is the meaningful equivalent of Zed's
 * expression. The traffic lights are an OS layer drawn over the webview, so the band
 * height does not clip them — this is purely how much of our own chrome sits up top.
 */

/** Height of the drag band, for layouts to offset content by. A CSS value, because
 *  the operator may set it (`lib/sizes.ts`). */
export const TITLE_BAR_HEIGHT = "var(--titlebar-height, 34px)";

const NAME = SETTINGS.find((s) => s.key === "titleBar.text")!;

export function TitleBar({ children }: { children?: React.ReactNode }) {
  const name = useSetting(NAME) as string;
  const isMac = navigator.userAgent.includes("Mac");

  return (
    <div
      data-tauri-drag-region="deep"
      className="title-bar chrome-black fixed inset-x-0 top-0 z-50 flex items-center justify-between pr-4"
      style={{ height: TITLE_BAR_HEIGHT, paddingLeft: isMac ? 82 : 16 }}
    >
      <span className="app-name micro select-none truncate">{name}</span>
      {children}
    </div>
  );
}
