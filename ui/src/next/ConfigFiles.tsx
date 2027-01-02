import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { api, isTauri } from "../lib/api";
import { openConfigFile, saveSettingsText, useSettingsFile } from "../lib/settings-file";
import { findSetting, readSettingsText } from "../lib/settings-text";
import { useTextDraft } from "../lib/text-draft";
import { fileOf } from "../lib/theme-file";
import { saveThemeText, type ThemeEntry } from "../lib/themes";
import { saveUserCss, useUserCss } from "../lib/user-css";

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Absent in a browser, where there is no editor to open. */
export function OpenFile({ name }: { name: string }) {
  const [error, setError] = useState<string | null>(null);
  if (!isTauri()) return null;
  return (
    <div className="st-open">
      <button type="button" className="st-button" onClick={() => void openConfigFile(name).then(() => setError(null), (e: unknown) => setError(e instanceof Error ? e.message : String(e)))}>
        Open in editor
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

/** When a version was replaced: the time, and the day if that was not today. */
const when = (id: string) => {
  const at = new Date(Number(id));
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, today ? { hour: "2-digit", minute: "2-digit", second: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

/** Go back to what a file held before. Nothing until there is something to go to. */
function Versions({ name, text, onRestore }: { name: string; text: string | null; onRestore: (text: string) => Promise<void> }) {
  const [versions, setVersions] = useState<{ id: string }[]>([]);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  // Read again once the file settles after a change.
  useEffect(() => {
    const timer = setTimeout(() => void api.configVersions(name).then(setVersions, () => setVersions([])), 400);
    return () => clearTimeout(timer);
  }, [name, text]);
  if (versions.length === 0) return null;
  const restore = async (id: string) => {
    try {
      await onRestore(await api.configVersion(name, id));
      setResult({ ok: true, text: `Back to ${when(id)}` });
    } catch (e) {
      setResult({ ok: false, text: said(e) });
    }
  };
  return (
    <div className="st-open">
      <select className="st-select" aria-label={`Earlier versions of ${name}`} value="" onChange={(e) => void restore(e.target.value)}>
        <option value="" disabled>
          Undo to…
        </option>
        {versions.map((v) => (
          <option key={v.id} value={v.id}>
            Before {when(v.id)}
          </option>
        ))}
      </select>
      {result && <span role={result.ok ? "status" : "alert"}>{result.text}</span>}
    </div>
  );
}

/** The file itself. Saved on request, since half-typed JSON is not valid JSON. */
export function JsonFile({ at }: { at?: string }) {
  const file = useSettingsFile();
  const box = useRef<HTMLTextAreaElement>(null);
  /** What is typed here, and the file it was typed over. `null` follows the file. */
  const [draft, setDraft] = useState<{ text: string; over: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const text = draft?.text ?? file.text ?? "";
  const problems = useMemo(() => (draft ? readSettingsText(draft.text).problems : file.problems), [draft, file.problems]);
  const dirty = draft !== null && draft.text !== file.text;

  useEffect(() => {
    const area = box.current;
    const found = at && area ? findSetting(area.value, at) : null;
    if (!area || !found) return;
    area.focus();
    area.setSelectionRange(found.start, found.end);
    const line = area.value.slice(0, found.start).split("\n").length;
    area.scrollTop = Math.max(0, (line - 6) * parseFloat(getComputedStyle(area).lineHeight));
  }, [at]);

  const save = async () => {
    if (!draft || !dirty) return;
    try {
      await saveSettingsText(draft.text, draft.over);
      setDraft(null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const drop = () => {
    setDraft(null);
    setError(null);
  };

  return (
    <div className="st-json">
      <header className="st-header">
        <div>
          <h1>settings.json</h1>
          <p className="st-path">{file.path}</p>
        </div>
        <div className="st-actions">
          <Versions name="settings.json" text={file.text} onRestore={(earlier) => saveSettingsText(earlier, file.text, true).then(drop)} />
          <OpenFile name="settings.json" />
          {dirty && (
            <button type="button" className="st-button" onClick={drop}>
              Discard
            </button>
          )}
          <button type="button" className="st-button st-primary" disabled={!dirty} onClick={() => void save()}>
            Save
          </button>
        </div>
      </header>
      <textarea
        ref={box}
        aria-label="settings.json"
        spellCheck={false}
        value={text}
        onChange={(e) => setDraft({ text: e.target.value, over: draft ? draft.over : file.text })}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            void save();
          }
        }}
      />
      {(error || file.error || problems.length > 0) && (
        <ul className="st-problems" role="alert">
          {(error ?? file.error) && <li>{error ?? file.error}</li>}
          {problems.map((p) => (
            <li key={`${p.line}${p.message}`}>
              Line {p.line}: {p.message}.
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * A theme's file or `rmux.css`, with the other one click away. Saved as it is
 * typed, so the main window previews every change.
 */
export function CssFile({ name, theme, onName, onDone }: { name: string; /** The theme on screen. */ theme: ThemeEntry; onName: (name: string) => void; onDone: () => void }) {
  const files = [
    { name: fileOf(theme.id), label: `${theme.theme.name} theme` },
    { name: "rmux.css", label: "rmux.css" },
  ];
  const tabs = (
    <div className="st-tabs" role="group" aria-label="Which file">
      {files.map((f) => (
        <button key={f.name} type="button" aria-pressed={f.name === name} onClick={() => onName(f.name)}>
          {f.label}
        </button>
      ))}
    </div>
  );
  return name === "rmux.css" ? <UserCssFile tabs={tabs} onDone={onDone} /> : <ThemeFile key={theme.id} theme={theme} tabs={tabs} onDone={onDone} />;
}

function UserCssFile({ tabs, onDone }: { tabs: ReactNode; onDone: () => void }) {
  const file = useUserCss();
  const draft = useTextDraft(file.css, saveUserCss);
  return (
    <CssEditor
      name="rmux.css"
      about="Your own styles, over every theme."
      path={file.path}
      saved={file.css}
      draft={file.ready && !file.error ? draft : null}
      problems={file.error ? [`${file.error}. Fix the file, then come back to this window.`] : []}
      onRestore={(text) => saveUserCss(text, file.css, true)}
      tabs={tabs}
      onDone={onDone}
    />
  );
}

function ThemeFile({ theme, tabs, onDone }: { theme: ThemeEntry; tabs: ReactNode; onDone: () => void }) {
  const draft = useTextDraft(theme.text, (text, expected) => saveThemeText(theme.id, text, expected ?? ""));
  return (
    <CssEditor
      name={fileOf(theme.id)}
      about="Every colour of this theme. Other styles go in rmux.css."
      path={theme.path}
      saved={theme.text}
      draft={draft}
      problems={theme.problems.map((p) => `Line ${p.line}: ${p.message}.`)}
      onRestore={(text) => saveThemeText(theme.id, text, theme.text, true)}
      tabs={tabs}
      onDone={onDone}
    />
  );
}

function CssEditor({
  name,
  about,
  path,
  saved,
  draft,
  problems,
  onRestore,
  tabs,
  onDone,
}: {
  name: string;
  about: string;
  path: string | null;
  saved: string | null;
  /** `null` while there is nothing that can be edited. */
  draft: ReturnType<typeof useTextDraft> | null;
  problems: string[];
  onRestore: (text: string) => Promise<void>;
  tabs: ReactNode;
  onDone: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const ready = draft !== null;
  useEffect(() => box.current?.focus(), [ready]);
  return (
    <div className="st-json">
      <header className="st-header">
        <div>
          {tabs}
          <p>{about} Saved and applied as you type.</p>
          <p className="st-path">{path ?? "Kept in this browser."}</p>
        </div>
        <div className="st-actions">
          {path && <Versions name={name} text={saved} onRestore={onRestore} />}
          {path && <OpenFile name={name} />}
          <button type="button" className="st-button st-primary" onClick={onDone}>
            Done
          </button>
        </div>
      </header>
      {draft && <textarea ref={box} aria-label={name} spellCheck={false} value={draft.text} onChange={(e) => draft.edit(e.target.value)} />}
      {(draft?.error || problems.length > 0) && (
        <ul className="st-problems" role="alert">
          {draft?.error && (
            <li>
              {draft.error}{" "}
              <button type="button" className="st-button" onClick={draft.showFile}>
                Show the file
              </button>
            </li>
          )}
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
