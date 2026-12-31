import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { rank, type Range, type SwitchItem } from "../lib/quick-switch";
import { StateDot } from "./StateDot";

/**
 * ⌘K / Ctrl+K quick switcher for the web build — the keyboard way to jump
 * between sessions when rmux-web is open on a real keyboard (a laptop browser),
 * which the phone's tap-first list never offered. It reuses the desktop's pure
 * ranking (`quick-switch.ts` › `rank`) so a query means the same thing on both.
 *
 * The modifier is platform-correct at the call site (⌘ on macOS, Ctrl
 * elsewhere), so this component only handles the list: type to filter, ↑↓ to
 * move, ↵ to open, esc to close.
 */
export function QuickSwitch({
  items,
  onPick,
  onClose,
}: {
  items: readonly SwitchItem[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const rows = useMemo(() => rank(items, query, [], null).rows, [items, query]);

  // A new query re-ranks from the top; clamp the cursor so it never points past
  // the shorter list.
  useEffect(() => {
    setSelected((s) => Math.min(s, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  useEffect(() => {
    rowRefs.current[selected]?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const choose = (i: number) => {
    const row = rows[i];
    if (!row) return;
    onPick(row.item.id);
    onClose();
  };

  return (
    <div className="m-sheet-backdrop" data-variant="full" onClick={onClose}>
      <div
        className="m-qs"
        role="dialog"
        aria-modal="true"
        aria-label="Switch session"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="m-qs-input"
          placeholder="Switch to a session…"
          value={query}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
              e.preventDefault();
              setSelected((s) => Math.min(s + 1, rows.length - 1));
            } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
              e.preventDefault();
              setSelected((s) => Math.max(s - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(selected);
            }
          }}
        />
        <div className="m-qs-list">
          {rows.length === 0 ? (
            <div className="m-qs-empty">No sessions match.</div>
          ) : (
            rows.map((row, i) => (
              <button
                key={row.item.id}
                ref={(el) => {
                  rowRefs.current[i] = el;
                }}
                type="button"
                className="m-qs-row"
                data-selected={i === selected}
                onMouseMove={() => setSelected(i)}
                onClick={() => choose(i)}
              >
                {row.item.state ? <StateDot state={row.item.state} /> : <span className="m-dot" aria-hidden="true" />}
                <span className="m-qs-name">{highlight(row.item.name, row.ranges)}</span>
                <span className="m-qs-where">
                  {row.item.project ? `${row.item.project} · ` : ""}
                  {row.item.machine}
                </span>
              </button>
            ))
          )}
        </div>
        <div className="m-qs-foot">↑↓ move · ↵ open · esc close</div>
      </div>
    </div>
  );
}

/** Bold the matched character ranges within `name`. */
function highlight(name: string, ranges: readonly Range[]): ReactNode {
  if (!ranges.length) return name;
  const out: ReactNode[] = [];
  let at = 0;
  ranges.forEach(([start, end], i) => {
    if (start > at) out.push(name.slice(at, start));
    out.push(<mark key={i}>{name.slice(start, end)}</mark>);
    at = end;
  });
  if (at < name.length) out.push(name.slice(at));
  return out;
}
