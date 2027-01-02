import { useMemo, useRef, useState } from "react";

import { SIDEBAR_SIZES, setSize, useSizes } from "../lib/sizes";
import { lastShownUi } from "../lib/ui-version";
import { rootVariables, saveUserCss, setUserCssOff, useUserCss } from "../lib/user-css";

const STARTER = `/* rmux.css — your own styles, applied on top of rmux as soon as you save.
   Every variable is listed in docs/customizing.md. Remove the slashes to try one. */

:root {
  /* --text: #ffffff; */
  /* --sidebar-row-height: 28px; */
}
`;

/** Settings › Customize: sizes, and the operator's own stylesheet. */
export function CustomizePanel() {
  const file = useUserCss();
  // Only the new UI reads these sizes; elsewhere the sliders would do nothing.
  const [nextUi] = useState(() => lastShownUi() === "next");
  const overridden = useMemo(() => (file.off ? new Set<string>() : rootVariables(file.css)), [file.css, file.off]);

  return (
    <section className="flex max-w-[560px] flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h2 className="kicker">CUSTOMIZE</h2>
        <p className="data text-[11px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
          Changes show in the main window straight away. Colours and fonts are in Appearance.
        </p>
      </header>
      {nextUi && <Sizes overridden={overridden} />}
      <CssFile />
    </section>
  );
}

function Sizes({ overridden }: { overridden: Set<string> }) {
  const sizes = useSizes();
  const [failed, setFailed] = useState(false);
  const set = (name: string, value: number | null) => setFailed(!setSize(name, value));

  return (
    <div className="flex flex-col gap-3" style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
      <span className="micro" style={{ color: "var(--text)" }}>
        SIDEBAR
      </span>
      {SIDEBAR_SIZES.map((size) => {
        const value = sizes[size.name] ?? size.fallback;
        const inFile = overridden.has(size.name);
        return (
          <div key={size.name} className="flex flex-col gap-1">
            <div className="flex items-baseline gap-2">
              <label className="micro flex-1" htmlFor={size.name}>
                {size.label}
              </label>
              {size.name in sizes && (
                <button type="button" className="chip" onClick={() => set(size.name, null)} aria-label={`Reset ${size.label.toLowerCase()}`}>
                  RESET
                </button>
              )}
              {!inFile && (
                <span className="data text-[11px]" style={{ color: "var(--text)" }}>
                  {value}px
                </span>
              )}
            </div>
            {inFile ? (
              <span className="data text-[10px] leading-relaxed" style={{ color: "var(--warn)" }}>
                Set by your CSS as {size.name}, which wins over this page.
              </span>
            ) : (
              <>
                <input
                  id={size.name}
                  type="range"
                  min={size.min}
                  max={size.max}
                  value={value}
                  onChange={(e) => set(size.name, Number(e.target.value))}
                  style={{ accentColor: "var(--accent)" }}
                />
                <span className="data text-[10px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
                  {size.hint}
                </span>
              </>
            )}
          </div>
        );
      })}
      {failed && <Problem>Could not save that change. Storage is full.</Problem>}
    </div>
  );
}

const Problem = ({ children }: { children: string }) => (
  <p className="data text-[11px] leading-relaxed" role="alert" style={{ color: "rgb(var(--primary))" }}>
    {children}
  </p>
);

function CssFile() {
  const file = useUserCss();
  /** What is in the box while it differs from the file; `null` follows the file. */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offFailed, setOffFailed] = useState(false);
  /** The file's contents the draft started from, and the newest text to save. */
  const base = useRef<string | null>(null);
  const latest = useRef<string | null>(null);
  const saving = useRef(false);

  // Saved on every keystroke, one write at a time, always the newest text.
  const save = async (text: string) => {
    if (latest.current === null) base.current = file.css;
    latest.current = text;
    setDraft(text);
    if (saving.current) return;
    saving.current = true;
    try {
      let written: string | null = null;
      while (latest.current !== null && latest.current !== written) {
        written = latest.current;
        await saveUserCss(written, base.current);
        base.current = written;
      }
      latest.current = null;
      setDraft(null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      saving.current = false;
    }
  };

  const showFile = () => {
    latest.current = null;
    setDraft(null);
    setError(null);
  };

  return (
    <div className="flex flex-col gap-2" style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
      <span className="micro" style={{ color: "var(--text)" }}>
        YOUR CSS
      </span>
      <p className="data text-[11px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
        {file.path ? (
          <>
            Edit it here, or open <span style={{ color: "var(--text)", userSelect: "text" }}>{file.path}</span> in any editor. It wins over
            every other setting.
          </>
        ) : (
          "Kept in this browser. It wins over every other setting."
        )}
      </p>

      {file.error ? (
        <Problem>{`${file.error}. Fix the file, then come back to this window.`}</Problem>
      ) : file.ready && file.css === null && draft === null ? (
        <button type="button" className="btn self-start" onClick={() => void save(STARTER)}>
          {file.path ? "Create the file" : "Start"}
        </button>
      ) : (
        file.ready && (
          <textarea
            aria-label="Your CSS"
            value={draft ?? file.css ?? ""}
            spellCheck={false}
            rows={14}
            onChange={(e) => void save(e.target.value)}
            className="data inset w-full resize-y px-2 py-[6px] text-[11px] leading-relaxed outline-none"
            style={{ border: "1px solid var(--border-strong)", color: "var(--text)", background: "transparent", minHeight: 140 }}
          />
        )
      )}
      {error && (
        <div className="flex items-start gap-2">
          <div className="flex-1">
            <Problem>{error}</Problem>
          </div>
          <button type="button" className="chip" onClick={showFile}>
            SHOW THE FILE
          </button>
        </div>
      )}

      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          checked={!file.off}
          style={{ accentColor: "rgb(var(--primary))", marginTop: 2 }}
          onChange={(e) => setOffFailed(!setUserCssOff(!e.target.checked))}
        />
        <span className="flex flex-col gap-[2px]">
          <span className="data text-[11px]" style={{ color: "var(--text)" }}>
            Apply my CSS
          </span>
          <span className="data text-[10px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
            Turn this off if a rule breaks the main window. This window never uses your CSS, so you can always get back here.
          </span>
        </span>
      </label>
      {offFailed && <Problem>Could not save that change. Storage is full.</Problem>}
    </div>
  );
}
