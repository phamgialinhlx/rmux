/**
 * Which optional buttons the bottom bar shows, per UI and per stored choice.
 *
 *     node --experimental-strip-types ui/bottom-bar-check.ts
 */
import { resolveBarItems } from "./src/lib/bottom-bar.ts";

let failed = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — got ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
}
const all = { progress: true, handsFree: true, layouts: true };

check("the current UI shows everything by default", resolveBarItems(null, "current"), all);
check("the new UI starts without Progress", resolveBarItems(null, "next"), { ...all, progress: false });
check("a choice beats the default, either way", resolveBarItems('{"progress":true}', "next"), all);
check("hiding one leaves the others", resolveBarItems('{"handsFree":false}', "current"), { ...all, handsFree: false });
check("a value that is not a boolean is ignored", resolveBarItems('{"layouts":"no"}', "current"), all);
check("unreadable storage is the defaults", resolveBarItems("{", "current"), all);
check("a stored null is the defaults", resolveBarItems("null", "current"), all);

if (failed) {
  console.error(`${failed} failed`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log("all passed");
}
