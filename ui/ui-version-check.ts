/**
 * Which UI a window shows: the current one unless the preview is asked for.
 *
 *     node --experimental-strip-types ui/ui-version-check.ts
 */
import { resolveUiVersion } from "./src/lib/ui-version.ts";

let failed = 0;
function check(name: string, got: string, want: string) {
  const ok = got === want;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — got ${got}, want ${want}`}`);
  if (!ok) failed++;
}

check("nothing set is the current UI", resolveUiVersion("", null), "current");
check("a saved preview is used", resolveUiVersion("", "next"), "next");
check("an invalid saved value is the current UI", resolveUiVersion("", "v2"), "current");
check("the URL selects the preview", resolveUiVersion("?ui=next", null), "next");
check("the URL beats a saved preview", resolveUiVersion("?ui=current", "next"), "current");
check("an invalid URL value falls through to the saved one", resolveUiVersion("?ui=nope", "next"), "next");
check("an invalid URL value alone is the current UI", resolveUiVersion("?ui=nope", null), "current");
check("other parameters do not matter", resolveUiVersion("?window=w2&ui=next", null), "next");

if (failed) {
  console.error(`${failed} failed`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log("all passed");
}
