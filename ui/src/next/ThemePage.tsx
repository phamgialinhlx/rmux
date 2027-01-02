import { useEffect, useRef, useState, type ReactNode } from "react";

import { PICTURE_TYPES, copyPicture } from "../components/BackgroundPicker";
import { api, isTauri } from "../lib/api";
import { announce, useSetting } from "../lib/settings-file";
import { SETTINGS, type Setting } from "../lib/settings-registry";
import { isLight, slots } from "../lib/theme";
import { COLOURS, fileOf } from "../lib/theme-file";
import { chooseTheme, duplicateTheme, removeTheme, resetTheme, setColours, useThemes, type ThemeEntry } from "../lib/themes";

const find = (key: string) => SETTINGS.find((s) => s.key === key)!;
const BACKGROUND = find("appearance.background");
const GLASS = find("appearance.glass");
/** Picked from the cards on this page, not in a row. */
const PICKED = new Set(["theme.name", "theme.light", "theme.dark"]);
const LOWER = SETTINGS.filter((s) => s.page === "theme" && !s.key.startsWith("theme."));

/** Whether a setting can do anything now. One that cannot is not shown. */
export function useApplies(): (s: Setting) => boolean {
  const background = useSetting(BACKGROUND) as string;
  const glassOn = useSetting(GLASS) === true;
  const [canGlass, setCanGlass] = useState(false);
  useEffect(() => {
    if (isTauri()) void api.glassStatus().then((s) => setCanGlass(s.available), () => undefined);
  }, []);
  // Glass shows what is behind the window, so a painted background covers it.
  const glass = canGlass && background === "desktop";
  return ({ key }) => {
    if (PICKED.has(key)) return false;
    if (key === "appearance.backgroundColor") return background === "color" || background === "image";
    if (key === "appearance.backgroundCover") return background !== "desktop";
    if (key === "appearance.glass") return glass;
    if (key === "appearance.glassClear" || key === "appearance.glassOverlay") return glass && glassOn;
    if (key === "appearance.panelOpacity") return !(glass && glassOn);
    return true;
  };
}

/** Pick a theme, change its colours, and set the rest of the look. All live. */
export function ThemePage({ rows, onFile }: { rows: (settings: readonly Setting[]) => ReactNode; onFile: () => void }) {
  const { entries, choice, shown, error } = useThemes();
  const current = entries.find((e) => e.id === shown)!;
  const background = useSetting(BACKGROUND);
  const exists = (id: string) => entries.some((e) => e.id.toLowerCase() === id.toLowerCase());
  const missing = (choice.follow ? [choice.light, choice.dark] : [choice.name]).filter((id) => !exists(id));
  const on = (e: ThemeEntry) => [...(choice.follow ? [isLight(e.theme) ? choice.light : choice.dark] : [choice.name])].some((id) => id.toLowerCase() === e.id.toLowerCase());

  return (
    <div className="st-theme-page">
      {rows([find("theme.followSystem")])}
      {missing.map((id) => (
        <p key={id} className="st-bad" role="alert">
          There is no “{id}” in the themes folder, so another theme is shown.
        </p>
      ))}
      {(["dark", "light"] as const).map((side) => (
        <div key={side}>
          <h2 className="st-section">
            {side === "dark" ? "Dark" : "Light"}
            {choice.follow && `, used while your computer is ${side}`}
          </h2>
          <div className="st-themes">
            {entries
              .filter((e) => isLight(e.theme) === (side === "light"))
              .map((e) => (
                <Card key={e.id} entry={e} on={on(e)} />
              ))}
          </div>
        </div>
      ))}
      <Colours key={current.id} entry={current} error={error} onFile={onFile} />
      {rows(LOWER)}
      {background === "image" && <Picture />}
    </div>
  );
}

function Card({ entry, on }: { entry: ThemeEntry; on: boolean }) {
  const { theme } = entry;
  const ui = slots(theme);
  const [failed, setFailed] = useState(false);
  return (
    <button type="button" className="st-theme" aria-pressed={on} title={fileOf(entry.id)} onClick={() => setFailed(!chooseTheme(entry.id))}>
      <span className="st-sample" aria-hidden="true" style={{ background: theme.background, color: ui.text }}>
        Aa
        {[ui.accent, ui.red, ui.yellow, ui.green, ui.mauve].map((colour, i) => (
          <i key={i} style={{ background: colour }} />
        ))}
      </span>
      <span className="st-theme-name">
        {theme.name}
        {entry.edited && <small>edited</small>}
      </span>
      {failed && <small role="alert">Could not save. Storage is full.</small>}
    </button>
  );
}

function Colours({ entry, error, onFile }: { entry: ThemeEntry; error: string | null; onFile: () => void }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(null);
    try {
      await work();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };
  const copy = async () => {
    chooseTheme(await duplicateTheme(entry.id));
  };
  const problem = entry.problems[0];

  return (
    <section>
      <div className="st-title">
        <h2 className="st-section">Colours in {entry.theme.name}</h2>
        {asking ? (
          <>
            <span>Delete this theme?</span>
            <button type="button" className="st-button" disabled={busy} onClick={() => void run(() => removeTheme(entry.id))}>
              Delete
            </button>
            <button type="button" className="st-button" disabled={busy} onClick={() => setAsking(false)}>
              Keep
            </button>
          </>
        ) : (
          <>
            {entry.edited && (
              <button type="button" className="st-button" disabled={busy} onClick={() => void run(() => resetTheme(entry.id))}>
                Reset
              </button>
            )}
            {!entry.builtIn && (
              <button type="button" className="st-button" disabled={busy} onClick={() => setAsking(true)}>
                Delete
              </button>
            )}
            <button type="button" className="st-button" disabled={busy} onClick={() => void run(copy)}>
              Duplicate
            </button>
          </>
        )}
      </div>
      {(failed ?? error) && (
        <p className="st-bad" role="alert">
          {failed ?? error}
        </p>
      )}
      {problem && (
        <div className="st-banner" role="alert">
          <span>
            {fileOf(entry.id)}, line {problem.line}: {problem.message}.
          </span>
          <button type="button" className="st-button" onClick={onFile}>
            Show the file
          </button>
        </div>
      )}
      {COLOURS.map((group) => (
        <div key={group.title} role="group" aria-label={group.title} className="st-colours">
          <h3>{group.title}</h3>
          <div>
            {group.colours.map((c) => (
              <label key={c.variable} title={c.variable}>
                <Swatch value={c.get(entry.theme)} onChange={(value) => setColours(entry.id, { [c.variable]: value })} />
                {c.label}
              </label>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

export function Swatch({ value, onChange, id, describedBy }: { value: string; onChange: (value: string) => void; id?: string; describedBy?: string }) {
  return (
    <span className="st-swatch" style={{ background: value }}>
      <input type="color" id={id} aria-describedby={describedBy} value={value} onChange={(e) => onChange(e.target.value)} />
    </span>
  );
}

const LOOK = BACKGROUND.storage;
const look = () => {
  try {
    return (JSON.parse(localStorage.getItem(LOOK) ?? "{}") as { backgroundImage?: string } | null) ?? {};
  } catch {
    return {};
  }
};

/** The picture behind the window. Not in settings.json: rmux keeps its own copy,
 *  and a path written there could not be shown. */
function Picture() {
  useSetting(BACKGROUND); // the picture is stored beside it, so this hears both
  const box = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const has = !!look().backgroundImage;
  const pick = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      announce(LOOK, JSON.stringify({ ...look(), backgroundImage: await copyPicture(file), background: "image" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      // So that choosing the same file again is still a change.
      if (box.current) box.current.value = "";
    }
  };
  return (
    <div className="st-row">
      <div className="st-text">
        <div className="st-label">Picture</div>
        <p>{has ? "Copied into rmux, so the original can be moved or deleted." : "None chosen yet. PNG, JPEG, GIF, WebP or SVG."}</p>
        {error && (
          <p className="st-bad" role="alert">
            {error}
          </p>
        )}
      </div>
      <button type="button" className="st-button" disabled={busy} onClick={() => box.current?.click()}>
        {busy ? "Copying…" : has ? "Change…" : "Choose…"}
      </button>
      <input ref={box} type="file" hidden accept={PICTURE_TYPES} onChange={(e) => e.target.files?.[0] && void pick(e.target.files[0])} />
    </div>
  );
}
