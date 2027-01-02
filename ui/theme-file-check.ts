/**
 * Themes as files: that every built-in survives the trip to its file and back
 * unchanged, that edits keep the operator's own text, and that no mistake can
 * leave the app without a colour.
 *
 *     node --experimental-strip-types ui/theme-file-check.ts
 */
import { BUILT_INS, deriveTokens, monacoTheme, parseHex, slots, terminalTheme, type Theme } from "./src/lib/theme.ts";
import { COLOURS, ORIGINAL_IDS, editTheme, findColour, labelOf, original, readTheme, slug, themeChanges, writeTheme } from "./src/lib/theme-file.ts";

let failed = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || got === undefined ? "" : `: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
}
const painted = (t: Theme) => JSON.stringify([deriveTokens(t), terminalTheme(t), monacoTheme(t)]).toLowerCase();
const all = COLOURS.flatMap((g) => g.colours);

check("file names are unique", new Set(ORIGINAL_IDS).size === BUILT_INS.length);
check("variables are unique", new Set(all.map((c) => c.variable)).size === all.length);
for (const t of BUILT_INS) {
  const id = slug(t.name);
  const text = writeTheme(t, id);
  // Read as somebody's own theme too, so nothing is filled in from the original.
  for (const as of [id, "copy-of-it"]) {
    const { theme, problems } = readTheme(text, as);
    check(`${t.name} as ${as} paints exactly as before`, painted(theme) === painted(t) && problems.length === 0, problems);
  }
  check(`${t.name}: every colour is in the file`, all.every((c) => text.includes(`${c.variable}: #`)));
  check(`${t.name}: keeps its name`, labelOf(id) === t.name);
}

check("names", slug("Rosé Pine (copy)") === "rose-pine-copy" && labelOf("rose-pine-copy") === "Rose Pine Copy" && labelOf("ma-théorie") === "Ma Théorie" && slug("☃") === "theme");
check("a name made here comes back to the same file", ["Nord (copy)", "My theme 2"].every((n) => slug(labelOf(slug(n))) === slug(n)));
check("a built-in is found whatever the case", original("NORD")?.name === "Nord");

const nord = original("nord")!;
const file = writeTheme(nord, "nord");
const mine = file.replace("  --needs-you", "  /* mine */\n  --needs-you");
const edited = editTheme(mine, { "--needs-you": "#123456" });
check("an edit changes one value and nothing else", edited === mine.replace(/(--needs-you: )#\w+/, "$1#123456"));
check("the edit is read back", readTheme(edited, "nord").theme.accent === "#123456");
check("a deleted line is the original colour", readTheme(file.replace(/.*--needs-you.*\n/, ""), "nord").theme.accent === nord.accent);
check("a deleted line can be set again", readTheme(editTheme(file.replace(/.*--needs-you.*\n/, ""), { "--needs-you": "#abcdef" }), "nord").theme.accent === "#abcdef");
check("a colour is found in the file", file.slice(...Object.values(findColour(file, "--app-bg")!) as [number, number]).startsWith("--app-bg: #"));

const signal = original("signal-room")!;
const room = writeTheme(signal, "signal-room");
const withSlot = editTheme(room, { "--mauve": "#010203" });
check("a worked-out colour can be set where it is listed", !withSlot.includes("/* --mauve") && readTheme(withSlot, "signal-room").theme.ui?.mauve === "#010203" && readTheme(withSlot, "signal-room").problems.length === 0);

const problem = (text: string, id = "mine", last?: Theme) => readTheme(text, id, last).problems.map((p) => `${p.line} ${p.message}`);
const complete = (text: string) => {
  const { theme } = readTheme(text, "mine");
  return [...all.map((c) => c.get(theme)), ...Object.values(slots(theme))].every((v) => parseHex(v) !== null);
};
for (const [name, text, expected] of [
  ["an empty file", "", "1 there is no :root"],
  ["not CSS", "hello", "1 “hello” is outside"],
  ["a bad colour", ":root {\n  --app-bg: bleu;\n}", "2 --app-bg needs a colour"],
  ["a colour without its #", ":root { --app-bg: 1e1e2e; }", "1 --app-bg needs a colour"],
  ["a missing ;", ":root {\n  --app-bg: #111111\n  --working: #222222;\n}", "2 a ; is missing"],
  ["a missing }", ":root {\n  --app-bg: #111111;\n", "1 the closing }"],
  ["an open comment", ":root { --app-bg: #111111; }\n/* oops", "2 this comment"],
  ["another rule", ":root { --app-bg: #111111; }\n.sidebar { color: red; }", "2 “.sidebar” is not used"],
  ["an unknown variable", ":root { --sidebar-row-height: 28px; }", "1 --sidebar-row-height is not part of a theme"],
  ["a bad side", ":root { color-scheme: dim; }", "1 color-scheme is light or dark"],
  ["a bad radius", ":root { --radius: 4em; }", "1 --radius is a size"],
  ["nested blocks", "@media (x) { :root { --app-bg: #111111; } }", "1 “@media"],
] as const) {
  const got = problem(text);
  check(`${name} is reported, and the theme is still complete`, got.some((p) => p.startsWith(expected)) && complete(text), got);
}
check("while a colour is half typed it stays what it was", readTheme(file.replace(/(--needs-you: )#\w+/, "$1#12"), "nord", { ...nord, accent: "#445566" }).theme.accent === "#445566");
check("a light file fills in from a light theme", readTheme(":root { color-scheme: light; }", "mine").theme.background === original("catppuccin-latte")!.background);
check("the changes between two themes", JSON.stringify(themeChanges(nord, { ...nord, red: "#000001", ui: { ...nord.ui, teal: "#000002" } })) === '{"--terminal-red":"#000001","--teal":"#000002"}');

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
if (failed) throw new Error(`${failed} failed`);
