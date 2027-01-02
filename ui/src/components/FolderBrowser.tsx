import { useCallback, useEffect, useState } from "react";

import { api, hasBackend, type DirEntry, type TargetRef } from "../lib/api";

/**
 * Browse a target's directories and pick one.
 *
 * Only folders are listed. You are choosing a project root, and showing files
 * would be offering hundreds of things that cannot be picked — noise that makes
 * the folders harder to find.
 *
 * Navigation is click-to-enter with a breadcrumb to climb back out, and the
 * currently open directory is always the one that gets opened. That ordering
 * matters: it means you can always see what you are about to choose, which is the
 * whole reason this replaced a text field you had to guess into.
 */

function FolderIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="square"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M3 6h6l2 2h10v11H3z" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="square"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1" />
      <path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" />
    </svg>
  );
}

/**
 * Why a typed folder name cannot be created, or `null` when it can.
 *
 * The name is joined onto the folder being browsed, so a separator would reach
 * somewhere other than where the operator is looking, and `.`/`..` name folders
 * that already exist. NUL cannot appear in a Unix filename at all.
 */
export function folderNameProblem(name: string): string | null {
  if (!name) return "type a name";
  if (name === "." || name === "..") return `"${name}" is not a new folder`;
  if (name.includes("/")) return "a name cannot contain /";
  if (name.includes("\0")) return "a name cannot contain NUL";
  return null;
}

/** Path split into clickable segments, each with the full path to jump to. */
function crumbs(path: string): { label: string; path: string }[] {
  const parts = path.split("/").filter(Boolean);
  const out = [{ label: "/", path: "/" }];
  let accumulated = "";
  for (const part of parts) {
    accumulated += `/${part}`;
    out.push({ label: part, path: accumulated });
  }
  return out;
}

export function FolderBrowser({
  target,
  initialPath,
  recents,
  onChoose,
  busy,
}: {
  target: TargetRef;
  initialPath: string;
  /** Folders previously opened on this target — the fastest way back to work. */
  recents: string[];
  onChoose: (path: string) => void;
  busy: boolean;
}) {
  const [path, setPath] = useState(initialPath);
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  // Filter the listing by name — a long directory (a home full of projects) is
  // faster to type into than to scan. Cleared on every navigation (see `load`),
  // because a stale needle in a new folder would hide everything.
  const [filter, setFilter] = useState("");
  // New-folder field: `null` while closed. Its error stays until the next
  // attempt, beside the field that caused it.
  const [newName, setNewName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(
    async (next: string) => {
      setLoading(true);
      setError(null);
      try {
        const listed = await api.fsList(target, next);
        setEntries(listed);
        setPath(next);
        setFilter(""); // a fresh folder starts with a fresh search
      } catch (e) {
        // Stay where we are on failure — a permission error should not strand
        // the user in a directory they cannot see.
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [target],
  );

  useEffect(() => {
    void load(initialPath);
  }, [load, initialPath]);

  const folders = (entries ?? [])
    .filter((e) => e.kind === "directory" || e.kind === "symlink")
    .filter((e) => showHidden || !e.name.startsWith("."));

  const needle = filter.trim().toLowerCase();
  const shown = needle ? folders.filter((e) => e.name.toLowerCase().includes(needle)) : folders;

  const enter = async (name: string) => {
    const child = await api.fsJoin(path, name);
    void load(child);
  };

  const cancelNew = () => {
    setNewName(null);
    setCreateError(null);
  };

  // Created inside the folder on screen, then entered — the browser always
  // opens the directory it is in, so entering it *is* selecting it. The backend
  // refuses to clobber (`mkdir`, not `mkdir -p`); its refusal is shown as-is.
  const createFolder = async () => {
    const name = (newName ?? "").trim();
    const problem = folderNameProblem(name);
    if (problem) {
      setCreateError(problem);
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const child = await api.fsJoin(path, name);
      await api.fsCreateDir(target, child);
      setNewName(null);
      await load(child);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  const goUp = async () => {
    const parent = await api.fsParent(path);
    if (parent) void load(parent);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Breadcrumb: shows exactly what will be opened, and climbs in one click. */}
      <div className="flex flex-wrap items-center gap-1">
        {crumbs(path).map((crumb, i, all) => (
          <span key={crumb.path} className="flex items-center gap-1">
            <button
              type="button"
              className="data text-[11px]"
              style={{ color: i === all.length - 1 ? "var(--text)" : "var(--text-soft)" }}
              onClick={() => void load(crumb.path)}
              disabled={loading}
            >
              {crumb.label}
            </button>
            {i < all.length - 1 && (
              <span className="micro" style={{ opacity: 0.5 }}>
                /
              </span>
            )}
          </span>
        ))}
        {loading && <span className="micro ml-1">…</span>}
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          className="chip"
          onClick={() => void goUp()}
          disabled={loading}
        >
          ↑ up
        </button>
        {/* Bordered and labelled, because two bare words side by side read as
            one control — "up hidden" rather than two separate actions. */}
        <button
          type="button"
          className="chip"
          aria-pressed={showHidden}
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? "hiding nothing" : "show hidden"}
        </button>
        {/* Absent without a backend: there is nothing to create the folder on. */}
        {hasBackend() && newName === null && (
          <button
            type="button"
            className="chip"
            onClick={() => {
              setNewName("");
              setCreateError(null);
            }}
            disabled={loading}
          >
            + new folder
          </button>
        )}
        <span className="micro ml-auto">
          {needle ? `${shown.length} of ${folders.length}` : folders.length} folder
          {(needle ? shown.length : folders.length) === 1 ? "" : "s"}
        </span>
      </div>

      {/* Filter the listing by name. Enter drills into the first match, so a
          folder a few levels down is type-type-Enter rather than click-click. */}
      <input
        className="data w-full px-2 py-[4px] text-[12px]"
        style={{ background: "var(--input-bg, transparent)", borderRadius: "var(--input-radius, 0)", border: "var(--input-border-width, 1px) solid var(--input-border, var(--border))", color: "var(--text)" }}
        placeholder="Search folders…"
        aria-label="Search folders in this directory"
        value={filter}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => setFilter(e.target.value)}
        onKeyDown={(e) => {
          // Keys typed here belong to the search, never to window shortcuts.
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            const first = shown[0];
            if (first) void enter(first.name); // `load` clears the filter
          } else if (e.key === "Escape") {
            e.preventDefault();
            setFilter("");
          }
        }}
      />

      {newName !== null && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <input
              autoFocus
              className="data min-w-0 flex-1 px-2 py-[4px] text-[12px]"
              style={{
                background: "var(--input-bg, transparent)",
                borderRadius: "var(--input-radius, 0)", border: "var(--input-border-width, 1px) solid var(--input-border, var(--border))",
                color: "var(--text)",
              }}
              placeholder={`new folder in ${path.split("/").filter(Boolean).pop() ?? path}`}
              aria-label="New folder name"
              value={newName}
              disabled={creating}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                // Keys typed into the name belong to the name: Enter must not
                // reach window shortcuts, and Escape closes this field rather
                // than the whole dialog.
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  void createFolder();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelNew();
                }
              }}
            />
            <button
              type="button"
              className="chip"
              onClick={() => void createFolder()}
              disabled={creating || loading}
            >
              {creating ? "Creating…" : "create"}
            </button>
            <button type="button" className="chip" onClick={cancelNew} disabled={creating}>
              cancel
            </button>
          </div>
          {createError && (
            <p role="alert" className="data text-[11px]" style={{ color: "rgb(var(--primary))" }}>
              {createError}
            </p>
          )}
        </div>
      )}

      <div
        // **A ceiling of its own, not an inherited one.**
        //
        // `flex-1` only bounds this list when an ancestor has a definite
        // height. Inside the rail it did; inside the quick-add modal, which
        // sizes to its content, nothing capped it — so a host with forty
        // conversations grew the dialog past the bottom of the screen, taking
        // its own buttons with it and leaving no way to scroll to them.
        // A `max-height` here is true in both, and cannot be undone by a
        // parent that has not been laid out yet.
        className="inset min-h-0 flex-1 overflow-y-auto"
        style={{ border: "1px solid var(--border)", maxHeight: "46vh" }}
      >
        {error && (
          <p role="alert" className="data p-2 text-[11px]" style={{ color: "rgb(var(--primary))" }}>
            {error}
          </p>
        )}

        {shown.map((entry) => (
          <button
            key={entry.name}
            type="button"
            onClick={() => void enter(entry.name)}
            disabled={loading}
            className="flex w-full items-center gap-2 px-2 py-[5px] text-left"
            style={{ color: entry.kind === "symlink" ? "var(--text-soft)" : "var(--text)" }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hover)")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
          >
            {entry.kind === "symlink" ? <LinkIcon /> : <FolderIcon />}
            <span className="data truncate text-[12px]">{entry.name}</span>
          </button>
        ))}

        {!error && entries && shown.length === 0 && (
          <p className="micro p-2 leading-relaxed">
            {needle
              ? `no folders match "${filter.trim()}" — press esc to clear`
              : "no sub-folders here — open this one, or go up"}
          </p>
        )}
      </div>

      {recents.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="micro">Recent on this host</span>
          <div className="flex flex-wrap gap-1">
            {recents.slice(0, 5).map((recent) => (
              <button
                key={recent}
                type="button"
                className="data px-2 py-[3px] text-[11px]"
                style={{ background: "var(--hover)", color: "var(--text-soft)" }}
                onClick={() => void load(recent)}
                title={recent}
              >
                {recent.split("/").filter(Boolean).pop() ?? recent}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* The current directory is what opens — always visible above the button,
          so there is never a question about what you are about to get. */}
      <button
        type="button"
        className="btn btn-primary w-full"
        onClick={() => onChoose(path)}
        disabled={busy || loading}
      >
        {busy ? "Opening…" : `Open ${path.split("/").filter(Boolean).pop() ?? path}`}
      </button>
    </div>
  );
}
