import { useState, type ReactNode } from "react";

import { setBarItem, useBarItems, type BarItem } from "../lib/bottom-bar";
import { useHandsFreeOn, writeHandsFree } from "../lib/hands-free";
import { setProgressEnabled, useProgressEnabled } from "../lib/progress-setting";
import { label, readBindings } from "../lib/shortcuts";
import { lastShownUi } from "../lib/ui-version";

/**
 * Settings › Features: the optional parts of the workbench, and which of them
 * keep a button in the bottom bar. Two separate questions, so two switches —
 * and the second is absent while the feature is off, when it could do nothing.
 */
export function FeaturesPanel() {
  const progress = useProgressEnabled();
  const handsFree = useHandsFreeOn();
  const [ui] = useState(lastShownUi);
  const bar = useBarItems(ui);
  const [failed, setFailed] = useState(false);

  const showInBar = (id: BarItem) => (
    <Switch label="Show in the bottom bar" checked={bar[id]} onChange={(on) => setFailed(!setBarItem(id, on))} />
  );

  return (
    <section className="flex max-w-[560px] flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h2 className="kicker">FEATURES</h2>
        <p className="data text-[11px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
          Optional parts of the workbench. Changes apply straight away.
        </p>
        {failed && (
          <p className="data text-[11px]" style={{ color: "rgb(var(--primary))" }}>
            Could not save that change. Storage is full.
          </p>
        )}
      </header>

      <Feature
        title="PROGRESS"
        about="A page with your day across every session: tasks done, focus time, prompts, commands and daily goals. The counts stay on this machine."
      >
        <Switch
          label="Track my progress"
          hint={
            progress
              ? `Open it with ${label(readBindings().progress)}${bar.progress ? "." : ", or from the TODAY panel in the right sidebar."}`
              : "Nothing is being recorded, and the page and the TODAY panel are hidden. What was recorded before is kept."
          }
          checked={progress}
          onChange={(on) => setFailed(!setProgressEnabled(on))}
        />
        {progress && showInBar("progress")}
      </Feature>

      <Feature
        title="HANDS-FREE"
        about="When a session on screen finishes or asks you something, the cursor moves to it, so you can just type. It waits while you are typing."
      >
        <Switch label="Move the cursor for me" checked={handsFree} onChange={writeHandsFree} />
        {showInBar("handsFree")}
        {handsFree && !bar.handsFree && (
          <p className="data text-[10px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
            It is still on. The bar briefly names the session each time the cursor moves.
          </p>
        )}
      </Feature>

      <Feature title="SAVED LAYOUTS" about="Save a tab's split under a name and open it again later. Hiding the button keeps the layouts you saved.">
        {showInBar("layouts")}
      </Feature>
    </section>
  );
}

function Feature({ title, about, children }: { title: string; about: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2" style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
      <span className="micro" style={{ color: "var(--text)" }}>
        {title}
      </span>
      <p className="data text-[11px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
        {about}
      </p>
      {children}
    </div>
  );
}

function Switch({
  label: text,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2">
      <input
        type="checkbox"
        checked={checked}
        style={{ accentColor: "rgb(var(--primary))", marginTop: 2 }}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="flex flex-col gap-[2px]">
        <span className="data text-[11px]" style={{ color: "var(--text)" }}>
          {text}
        </span>
        {hint && (
          <span className="data text-[10px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}
