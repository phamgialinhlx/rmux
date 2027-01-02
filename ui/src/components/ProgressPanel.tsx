import { useState } from "react";

import { setProgressEnabled, useProgressEnabled } from "../lib/progress-setting";
import { label, readBindings } from "../lib/shortcuts";

/** Settings › Progress: one switch for the page and everything it records. */
export function ProgressPanel() {
  const on = useProgressEnabled();
  const [failed, setFailed] = useState(false);

  return (
    <section className="flex max-w-[560px] flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h2 className="kicker">PROGRESS</h2>
        <p className="data text-[11px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
          A page with your day across every session: tasks done, focus time, prompts, commands and daily goals. The
          counts stay on this machine.
        </p>
      </header>

      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          checked={on}
          style={{ accentColor: "rgb(var(--primary))", marginTop: 2 }}
          onChange={(e) => setFailed(!setProgressEnabled(e.target.checked))}
        />
        <span className="flex flex-col gap-[2px]">
          <span className="data text-[11px]" style={{ color: "var(--text)" }}>
            Track my progress
          </span>
          <span className="data text-[10px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
            {on
              ? `Open it with ${label(readBindings().progress)}, or from the TODAY panel in the right sidebar.`
              : "Nothing is being recorded, and the page and the TODAY panel are hidden. What was recorded before is kept."}
          </span>
          {failed && (
            <span className="data text-[10px]" style={{ color: "rgb(var(--primary))" }}>
              Could not save this. Storage is full.
            </span>
          )}
        </span>
      </label>
    </section>
  );
}
