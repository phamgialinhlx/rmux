import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ClaudeAccountPanel } from "../components/ClaudeAccountPanel";
import { CommandLinePanel } from "../components/CommandLinePanel";
import { DiagnosticsPanel } from "../components/DiagnosticsPanel";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { ModelProfilesPanel } from "../components/ModelProfilesPanel";
import { RedstonePanel } from "../components/RedstonePanel";
import { ShortcutSettings } from "../components/ShortcutSettings";
import { TITLE_BAR_HEIGHT, TitleBar } from "../components/TitleBar";
import { UpdatesPanel } from "../components/UpdateStrip";
import { isTauri } from "../lib/api";
import { invoke } from "../lib/bridge";
import { setSetting, useSetting, useSettingsFile } from "../lib/settings-file";
import { SETTINGS, type Setting, type SettingPage } from "../lib/settings-registry";
import { SIZES } from "../lib/sizes";
import { fileOf } from "../lib/theme-file";
import { useThemes } from "../lib/themes";
import { rootVariables, useUserCss } from "../lib/user-css";
import { CssFile, JsonFile } from "./ConfigFiles";
import { Swatch, ThemePage, useApplies } from "./ThemePage";
import "./next.css";

type PageId = SettingPage | "claude" | "models" | "redstone" | "cli";
type Page = {
  id: PageId;
  label: string;
  about: string;
  /** More words that should find it. */
  words?: string;
  /** A panel shared with the current UI, for what is more than a list of values. */
  panel?: () => ReactNode;
  /** Shown under the rows. */
  extra?: () => ReactNode;
  /** rmux.css can change what this page sets, so its header opens it. */
  css?: boolean;
};

const GROUPS: { label: string; pages: Page[] }[] = [
  {
    label: "Workbench",
    pages: [
      { id: "general", label: "General", about: "Optional features, and what the bottom bar shows." },
      { id: "editor", label: "Editor", about: "For files opened in rmux." },
      { id: "notifications", label: "Notifications", about: "When a session finishes or needs an answer.", extra: () => <TestNotification /> },
      { id: "shortcuts", label: "Shortcuts", about: "Move around without the mouse.", words: "keyboard keys prefix", panel: () => <ShortcutSettings /> },
    ],
  },
  {
    label: "Appearance",
    pages: [
      { id: "theme", label: "Theme", about: "Colours, fonts and background. Changes show in the main window at once.", words: "palette colours light dark wallpaper", css: true },
      { id: "layout", label: "Layout", about: "The title, sizes, borders and corners. Changes show in the main window at once.", words: "button radius sidebar tabs panes", css: true },
    ],
  },
  {
    label: "Agents",
    pages: [
      { id: "claude", label: "Claude account", about: "The account your sessions run as.", words: "login token sign in", panel: () => <ClaudeAccountPanel /> },
      { id: "models", label: "Models", about: "Run against Kimi, GLM or a gateway.", words: "profiles openai api key", panel: () => <ModelProfilesPanel /> },
      { id: "redstone", label: "Redstone", about: "Let its agent drive a server's sessions.", words: "bridge", panel: () => <RedstonePanel /> },
    ],
  },
  {
    label: "System",
    pages: [
      { id: "connections", label: "Connections", about: "How rmux reaches your hosts, and what it may change there.", words: "ssh mosh" },
      { id: "cli", label: "Command line", about: "Use rmux from any terminal.", words: "cli shell install", panel: () => <CommandLinePanel /> },
      { id: "updates", label: "Updates", about: "This version, and getting the next one.", panel: () => <UpdatesPanel /> },
      { id: "diagnostics", label: "Diagnostics", about: "Export the log when something breaks.", words: "logs debug", panel: () => <DiagnosticsPanel /> },
    ],
  },
];
const PAGES = GROUPS.flatMap((g) => g.pages);

/** Edited in a panel of its own or in the file, so there is no row to draw. */
const hasControl = (s: Setting) => s.type.kind !== "other";

/**
 * Settings for the new UI: one list of pages, one kind of row, one search — and
 * `settings.json` beside them, always showing the same values.
 */
export function NextSettings() {
  const [page, setPage] = useState<PageId>("general");
  const [query, setQuery] = useState("");
  /** A file shown in place of the page; `settings.json` at this setting if named. */
  const [view, setView] = useState<{ file: "json"; at?: string } | { file: "css"; name: string } | null>(null);
  const json = view?.file === "json" ? view : null;
  const search = useRef<HTMLInputElement>(null);
  const file = useSettingsFile();
  const current = PAGES.find((p) => p.id === page)!;
  const needle = query.trim().toLowerCase();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = (id: PageId) => {
    setPage(id);
    setQuery("");
    setView(null);
  };
  /** Over the page it was opened from, or Theme when it was found by search. */
  const showCss = (name: string) => {
    if (needle) setPage("theme");
    setQuery("");
    setView({ file: "css", name });
  };
  const { entries, shown } = useThemes();
  const theme = entries.find((e) => e.id === shown)!;
  const showInFile = file.path ? (key: string) => setView({ file: "json", at: key }) : undefined;

  return (
    <div className="st flex h-full w-full flex-col overflow-hidden">
      <div className="atmosphere" />
      <TitleBar />
      <div className="flex min-h-0 flex-1" style={{ paddingTop: TITLE_BAR_HEIGHT }}>
        <nav className="st-nav" aria-label="Settings">
          <input
            ref={search}
            type="search"
            className="st-search"
            placeholder="Search settings"
            aria-label="Search settings"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setView(null);
            }}
            onKeyDown={(e) => e.key === "Escape" && setQuery("")}
          />
          <div className="st-pages">
            {GROUPS.map((group) => (
              <div key={group.label} role="group" aria-label={group.label}>
                <span className="st-group">{group.label}</span>
                {group.pages.map((p) => (
                  <button key={p.id} type="button" className="st-page" aria-current={!needle && !json && page === p.id ? "page" : undefined} onClick={() => go(p.id)}>
                    {p.label}
                  </button>
                ))}
              </div>
            ))}
          </div>
          {file.path && (
            <button type="button" className="st-page st-file" aria-current={json ? "page" : undefined} onClick={() => setView(json ? null : { file: "json" })}>
              <span aria-hidden="true">{"{ }"}</span> settings.json
              {(file.problems.length > 0 || file.error) && <span className="st-badge" aria-label="has problems" />}
            </button>
          )}
        </nav>

        <main className="st-main">
          {json && <JsonFile at={json.at} />}
          {view?.file === "css" && <CssFile name={view.name} theme={theme} onName={(name) => setView({ file: "css", name })} onDone={() => setView(null)} />}
          {/* Hidden, not unmounted: a page may hold a half-filled form. */}
          <div className="st-view" hidden={view !== null}>
            {(file.broken || file.error) && (
              <div className="st-banner" role="alert">
                <span>
                  {file.error ?? `settings.json has a mistake on line ${file.problems[0]?.line}: ${file.problems[0]?.message}.`} Changes made here
                  are not saved to it until this is fixed.
                </span>
                <button type="button" className="st-button" onClick={() => setView({ file: "json" })}>
                  Show the file
                </button>
              </div>
            )}
            {needle ? (
              <Results needle={needle} onPage={go} onCss={() => showCss("rmux.css")} showInFile={showInFile} />
            ) : (
              <ErrorBoundary key={page} label={current.label}>
                <PageHeader page={current} onCss={() => showCss(page === "theme" ? fileOf(theme.id) : "rmux.css")} />
                {page === "theme" ? (
                  <ThemePage rows={(settings) => <Rows settings={settings} showInFile={showInFile} />} onFile={() => showCss(fileOf(theme.id))} />
                ) : current.panel ? (
                  <div className="st-panel" key={file.revision}>
                    {current.panel()}
                  </div>
                ) : (
                  <Rows settings={SETTINGS.filter((s) => s.page === page && hasControl(s))} showInFile={showInFile} />
                )}
                {current.extra?.()}
              </ErrorBoundary>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

function PageHeader({ page, onCss }: { page: Page; onCss: () => void }) {
  return (
    <header className="st-header">
      <div>
        <h1>{page.label}</h1>
        <p>{page.about}</p>
      </div>
      {page.css && (
        <button type="button" className="st-button" onClick={onCss}>
          Edit CSS
        </button>
      )}
    </header>
  );
}

function Results({ needle, onPage, onCss, showInFile }: { needle: string; onPage: (id: PageId) => void; onCss: () => void; showInFile?: (key: string) => void }) {
  const words = needle.split(/\s+/);
  const has = (...texts: (string | undefined)[]) => words.every((w) => texts.join(" ").toLowerCase().includes(w));
  const links = [
    ...PAGES.filter((p) => has(p.label, p.about, p.words)).map((p) => ({ label: p.label, about: p.about, open: () => onPage(p.id) })),
    ...(has("rmux.css your own css styles stylesheet variables") ? [{ label: "rmux.css", about: "Your own styles, on top of everything else.", open: onCss }] : []),
  ];
  const applies = useApplies();
  const found = PAGES.map((p) => ({
    page: p,
    settings: SETTINGS.filter((s) => s.page === p.id && applies(s) && (hasControl(s) || showInFile) && has(p.label, s.group, s.label, s.hint, s.key)),
  })).filter((r) => r.settings.length > 0);

  if (links.length === 0 && found.length === 0) return <p className="st-empty">Nothing matches “{needle}”.</p>;
  return (
    <>
      {links.length > 0 && (
        <div className="st-links">
          {links.map((l) => (
            <button key={l.label} type="button" onClick={l.open}>
              <span>{l.label}</span>
              <span>{l.about}</span>
            </button>
          ))}
        </div>
      )}
      {found.map(({ page, settings }) => (
        <section key={page.id}>
          <h2 className="st-section">{page.label}</h2>
          <Rows settings={settings} showInFile={showInFile} flat />
        </section>
      ))}
    </>
  );
}

function Rows({ settings: all, showInFile, flat }: { settings: readonly Setting[]; showInFile?: (key: string) => void; flat?: boolean }) {
  const applies = useApplies();
  const settings = all.filter(applies);
  const css = useUserCss();
  const inCss = useMemo(() => rootVariables(css.css), [css.css]);
  return (
    <div className="st-rows">
      {settings.map((s, i) => {
        const variable = SIZES.find((size) => size.key === s.key)?.name;
        return (
          <Needed key={s.key} by={s}>
            {!flat && s.group && s.group !== settings[i - 1]?.group && <h2 className="st-section">{s.group}</h2>}
            <Row setting={s} named={flat ? s.group : undefined} showInFile={showInFile} overriddenBy={variable && inCss.has(variable) ? variable : undefined} />
          </Needed>
        );
      })}
    </div>
  );
}

/** Nothing, while the switch this setting depends on is off. */
function Needed({ by, children }: { by: Setting; children: ReactNode }) {
  const on = useSetting(SETTINGS.find((s) => s.key === by.needs) ?? by);
  return by.needs && on === false ? null : <div>{children}</div>;
}

function Row({
  setting,
  named,
  overriddenBy,
  showInFile,
}: {
  setting: Setting;
  /** Its group, where the heading is not there to say it. */
  named?: string;
  /** The CSS variable in rmux.css that decides this instead. */
  overriddenBy?: string;
  showInFile?: (key: string) => void;
}) {
  const value = useSetting(setting);
  const [failed, setFailed] = useState(false);
  const change = (next: unknown) => setFailed(!setSetting(setting, next));
  const changed = JSON.stringify(value) !== JSON.stringify(setting.fallback);
  const id = `st-${setting.key}`;

  return (
    <div className="st-row">
      <div className="st-text">
        <div className="st-label">
          <label htmlFor={setting.type.kind === "set" ? undefined : id}>
            {named && <span>{named}: </span>}
            {setting.label}
          </label>
          {changed && !overriddenBy && (
            <button type="button" className="st-reset" onClick={() => change(setting.fallback)} title="Back to the default">
              Reset
            </button>
          )}
          {showInFile && (
            <button type="button" className="st-key" onClick={() => showInFile(setting.key)} title="Show in settings.json">
              {setting.key}
            </button>
          )}
        </div>
        <p id={`${id}-hint`}>{setting.hint}</p>
        {setting.type.kind === "set" && !overriddenBy && (
          <div role="group" aria-label={setting.label} className="st-set">
            {setting.type.options.map((o) => {
              const list = value as string[];
              return (
                <label key={o.value}>
                  <input type="checkbox" checked={list.includes(o.value)} onChange={(e) => change(e.target.checked ? [...list, o.value] : list.filter((v) => v !== o.value))} />
                  {o.label}
                </label>
              );
            })}
          </div>
        )}
        {overriddenBy && <p className="st-warn">Set by {overriddenBy} in rmux.css, which wins.</p>}
        {failed && (
          <p className="st-bad" role="alert">
            Could not save that change. Storage is full.
          </p>
        )}
      </div>
      {!overriddenBy && <Control id={id} setting={setting} value={value} onChange={change} onFile={showInFile && (() => showInFile(setting.key))} />}
    </div>
  );
}

function Control({ id, setting, value, onChange, onFile }: { id: string; setting: Setting; value: unknown; onChange: (value: unknown) => void; onFile?: () => void }) {
  const { type } = setting;
  const hint = `${id}-hint`;
  switch (type.kind) {
    case "switch":
      return <button type="button" role="switch" id={id} aria-checked={value === true} aria-describedby={hint} className="st-switch" onClick={() => onChange(value !== true)} />;
    case "number":
      return (
        <div className="st-number">
          <input type="range" id={id} aria-describedby={hint} min={type.min} max={type.max} value={value as number} onChange={(e) => onChange(Number(e.target.value))} />
          <output htmlFor={id}>
            {String(value)}
            {type.unit}
          </output>
        </div>
      );
    case "choice":
      return (
        <select id={id} aria-describedby={hint} className="st-select" value={JSON.stringify(value)} onChange={(e) => onChange(JSON.parse(e.target.value))}>
          {type.options.map((o) => (
            <option key={o.label} value={JSON.stringify(o.value)}>
              {o.label}
            </option>
          ))}
        </select>
      );
    case "text":
      return <input type="text" id={id} aria-describedby={hint} className="st-textbox" maxLength={type.max} value={value as string} onChange={(e) => onChange(e.target.value)} />;
    case "colour":
      return <Swatch id={id} describedBy={hint} value={value as string} onChange={onChange} />;
    case "set":
      return null; // under the hint, where there is room
    case "other":
      return onFile ? (
        <button type="button" id={id} aria-describedby={hint} className="st-button" onClick={onFile}>
          Edit in settings.json
        </button>
      ) : null;
  }
}

function TestNotification() {
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (!isTauri()) return null;
  const send = async () => {
    try {
      await invoke("notify", { session: `test-${Date.now()}`, title: "rmux", body: "Notifications are working. This is what Claude finishing looks like." });
      setResult({ ok: true, text: "Sent. If nothing appeared, your system is blocking it: check its notification settings for rmux." });
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };
  return (
    <div className="st-row">
      <div className="st-text">
        <div className="st-label">Test it</div>
        <p role="status" className={result && !result.ok ? "st-bad" : undefined}>
          {result?.text ?? "Sends one notification now."}
        </p>
      </div>
      <button type="button" className="st-button" onClick={() => void send()}>
        Send
      </button>
    </div>
  );
}
