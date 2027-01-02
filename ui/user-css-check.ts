/**
 * The rmux.css a new user gets: it lists everything documented, changes nothing
 * as it is, and each line works once its comment marks are removed.
 *
 *     node --experimental-strip-types ui/user-css-check.ts
 */
import { DEFAULT_THEME, deriveTokens, parseHex } from "./src/lib/theme.ts";
import { TERMINAL_COLOURS } from "./src/lib/theme-file.ts";
import { STARTER, VARIABLES } from "./src/lib/user-css-starter.ts";

// Not `node:fs` types: this project does not install them.
const { readFileSync, readdirSync } = (globalThis as unknown as {
  process: { getBuiltinModule(name: string): { readFileSync(path: URL, encoding: string): string; readdirSync(path: URL, o: { recursive: true }): string[] } };
}).process.getBuiltinModule("node:fs");
const docs = readFileSync(new URL("../docs/customizing.md", import.meta.url), "utf8");
const src = new URL("./src/", import.meta.url);
const sources = readdirSync(src, { recursive: true })
  .filter((f) => /\.(css|tsx?)$/.test(f) && !f.includes("user-css-starter"))
  .map((f) => readFileSync(new URL(f.split("/").map(encodeURIComponent).join("/"), src), "utf8"))
  .join("\n");

let failed = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
}

const lines = VARIABLES.flatMap((g) => g.lines);
const tokens = deriveTokens(DEFAULT_THEME);
const live = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
check("as it comes, it sets nothing", live(STARTER) === ":root{}");
check("no variable is listed twice", new Set(lines.map(([name]) => name)).size === lines.length);
for (const [name, value] of lines) {
  const terminal = TERMINAL_COLOURS.some((c) => c.variable === name);
  check(`${name}: works without its comment marks`, live(STARTER.replace(`/* ${name}: ${value}; */`, `${name}: ${value};`)) === `:root{${name}:${value.replace(/\s+/g, "")};}`);
  const themed = name in tokens || name === "--font-display" || name === "--font-mono";
  // The bars share one rule, as do cards and text boxes; each hands it its own colour.
  const bar = ["--bar-bg", "--inset-own-bg"].some((own) => sources.includes(`${own}: var(${name})`) && sources.includes(`var(${own}, ${value})`));
  // Anything else has its default beside it in the stylesheet, and must match it.
  check(`${name}: is read by the app`, bar || (terminal ? parseHex(value) !== null : sources.includes(themed ? `var(${name}` : `var(${name}, ${value})`)));
  if (name in tokens) check(`${name}: shows its real default`, tokens[name] === value);
}
for (const [, name] of docs.slice(docs.indexOf("## rmux.css")).matchAll(/`(--[\w-]+)`/g)) check(`${name}: documented, so listed`, lines.some(([n]) => n === name));
// A variable of these kinds that is not listed is one nobody can find.
for (const name of new Set([...sources.matchAll(/var\((--(?:titlebar|sidebar|button|small-button|main-button|input|tab|tabbar|pane|card|bottombar|menu|dialog)-[\w-]+)/g)].map((m) => m[1]!))) check(`${name}: used, so listed`, lines.some(([n]) => n === name));

if (failed) {
  console.error(`${failed} failed`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log("all passed");
}
