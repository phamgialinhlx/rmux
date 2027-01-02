import { App as CurrentApp } from "../App";
import { Sidebar } from "./Sidebar";
import "./next.css";

/**
 * The new UI, off by default (`lib/ui-version.ts`).
 *
 * It starts as the current UI and replaces one area at a time, so it is usable
 * throughout. State and behaviour stay in `ui/src/lib`, shared by both: the saved
 * workspace format must not change here, or switching back would lose sessions.
 */
export function NextApp() {
  return <CurrentApp Sidebar={Sidebar} progressInFooter={false} />;
}
