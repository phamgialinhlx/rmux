import { useState } from "react";

import { AppearancePanel } from "./AppearancePanel";
import { CssPanel } from "./CssPanel";

/**
 * Settings › Appearance: the theme, with a button for your own CSS.
 *
 * The CSS replaces the theme while it is open, rather than sitting under it: the
 * theme waits for Apply, while CSS acts at once.
 */
export function AppearanceSection() {
  const [css, setCss] = useState(false);

  return (
    <>
      <header className="flex max-w-[560px] items-center justify-between gap-3 pb-5">
        <h2 className="kicker">{css ? "RMUX.CSS" : "APPEARANCE"}</h2>
        <button type="button" className="chip" onClick={() => setCss(!css)}>
          {css ? "BACK TO THEME" : "EDIT CSS"}
        </button>
      </header>

      {/* Hidden, not unmounted: it holds changes that have not been applied. */}
      <div hidden={css}>
        <AppearancePanel />
      </div>
      {css && (
        <div className="pb-6">
          <CssPanel />
        </div>
      )}
    </>
  );
}
