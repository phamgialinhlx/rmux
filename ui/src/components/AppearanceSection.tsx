import { useState } from "react";

import { lastShownUi } from "../lib/ui-version";
import { AppearancePanel } from "./AppearancePanel";
import { CssPanel, SizesPanel } from "./SizesAndCss";

type Tab = "theme" | "sizes" | "css";

/**
 * Settings › Appearance: everything about how rmux looks, in one place.
 *
 * Tabs rather than one long page because the theme waits for Apply, while sizes
 * and CSS act at once; under one Apply bar, which is which would be a guess.
 */
export function AppearanceSection() {
  const [tab, setTab] = useState<Tab>("theme");
  // Only the new UI reads the sizes; elsewhere the sliders would do nothing.
  const [nextUi] = useState(() => lastShownUi() === "next");
  const tabs: { id: Tab; label: string }[] = [
    { id: "theme", label: "THEME" },
    ...(nextUi ? [{ id: "sizes" as const, label: "SIZES" }] : []),
    { id: "css", label: "YOUR CSS" },
  ];

  return (
    <>
      <header className="flex max-w-[560px] flex-col gap-3 pb-5">
        <h2 className="kicker">APPEARANCE</h2>
        <div role="tablist" aria-label="Appearance" className="flex gap-1" style={{ borderBottom: "1px solid var(--border)" }}>
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`appearance-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`appearance-${id}`}
              onClick={() => setTab(id)}
              className="micro px-2 py-[6px]"
              style={{
                color: tab === id ? "var(--text)" : "var(--text-soft)",
                borderBottom: `2px solid ${tab === id ? "var(--accent)" : "transparent"}`,
                marginBottom: -1,
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {/* Hidden, not unmounted: it holds changes that have not been applied. */}
      <div role="tabpanel" id="appearance-theme" aria-labelledby="appearance-tab-theme" hidden={tab !== "theme"}>
        <AppearancePanel />
      </div>
      {tab === "sizes" && (
        <div role="tabpanel" id="appearance-sizes" aria-labelledby="appearance-tab-sizes" className="pb-6">
          <SizesPanel />
        </div>
      )}
      {tab === "css" && (
        <div role="tabpanel" id="appearance-css" aria-labelledby="appearance-tab-css" className="pb-6">
          <CssPanel />
        </div>
      )}
    </>
  );
}
