/**
 * The adjustable sizes: what is accepted from storage, and that each one is
 * really used by a stylesheet with the same default.
 *
 *     node --experimental-strip-types ui/sizes-check.ts
 */
import { SIZES, resolveSizes } from "./src/lib/sizes.ts";

// Not `node:fs` types: this project does not install them.
const { readFileSync } = (globalThis as unknown as {
  process: { getBuiltinModule(name: string): { readFileSync(path: URL, encoding: string): string } };
}).process.getBuiltinModule("node:fs");
const css = ["next/next.css", "styles/signal-room.css", "styles/layout.css", "components/TitleBar.tsx", "components/WidgetRail.tsx"].map((f) => readFileSync(new URL(`./src/${f}`, import.meta.url), "utf8")).join("\n");

let failed = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

check("nothing stored is nothing changed", same(resolveSizes(null), {}));
check("a valid size is kept", same(resolveSizes('{"--sidebar-row-height":30}'), { "--sidebar-row-height": 30 }));
check("out of range is dropped", same(resolveSizes('{"--sidebar-row-height":900}'), {}));
check("a string is dropped", same(resolveSizes('{"--sidebar-row-height":"30"}'), {}));
check("an unknown name is dropped", same(resolveSizes('{"--text":12}'), {}));
check("unreadable storage is the defaults", same(resolveSizes("{"), {}) && same(resolveSizes("null"), {}));
for (const { name, fallback, css: written } of SIZES) check(`${name} is used with its default`, css.includes(`var(${name}, ${written ?? `${fallback}px`})`));

if (failed) {
  console.error(`${failed} failed`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log("all passed");
}
