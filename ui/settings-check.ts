/**
 * settings.json: that every setting survives the trip to the file and back, that
 * edits keep the operator's own text, and that mistakes are reported.
 *
 *     node --experimental-strip-types ui/settings-check.ts
 */
import { SETTINGS, accepts } from "./src/lib/settings-registry.ts";
import { editSettingsText, findSetting, newSettingsText, readSettingsText } from "./src/lib/settings-text.ts";

let failed = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

check("a setting only depends on a switch", SETTINGS.every((s) => !s.needs || SETTINGS.find((o) => o.key === s.needs)?.type.kind === "switch"));
check("names are unique", new Set(SETTINGS.map((s) => s.key)).size === SETTINGS.length);
for (const s of SETTINGS) {
  check(`${s.key}: nothing stored is the default, which it accepts`, same(s.get(null), s.fallback) && accepts(s.type, s.fallback));
  // Any text is a good one where text is what is asked for.
  if (s.type.kind !== "text") check(`${s.key}: rubbish in storage is the default`, same(s.get("{]"), s.fallback));
  const others =
    s.type.kind === "switch" ? [true, false]
    : s.type.kind === "number" ? [s.type.min, s.type.max, s.fallback]
    : s.type.kind === "choice" ? s.type.options.map((o) => o.value)
    : s.type.kind === "set" ? [[], s.type.options.slice(1, 3).map((o) => o.value), s.fallback]
    : [s.fallback];
  check(`${s.key}: every value survives being stored`, others.every((v) => same(s.get(s.set(s.set(null, others[0]), v)), v)));
}
// Settings sharing one key must not disturb each other.
const shared = SETTINGS.filter((s) => s.storage === "rmux.appearance");
let raw: string | null = JSON.stringify({ backgroundImage: "/a.png" });
for (const s of shared) raw = s.set(raw, s.fallback);
check("a field rmux keeps to itself is left alone", raw!.includes("/a.png"));

const fresh = newSettingsText((s) => s.fallback);
const read = readSettingsText(fresh);
check("a new file lists every setting, without problems", read.values.size === SETTINGS.length && read.problems.length === 0);

const mine = '// mine\n{\n  "editor.autosave": true, // keep this\n  "future.thing": 1,\n}\n';
const edited = editSettingsText(mine, new Map<string, unknown>([["editor.autosave", false], ["sidebar.rowHeight", 30]]));
check("an edit keeps comments and unknown settings", edited.includes("// mine") && edited.includes("// keep this") && edited.includes('"future.thing": 1'));
check("an edit changes and adds values", readSettingsText(edited).values.get("editor.autosave") === false && readSettingsText(edited).values.get("sidebar.rowHeight") === 30);
const without = fresh.replace(/.*\n.*"editor\.autosave".*\n/, "");
const back = editSettingsText(without, new Map<string, unknown>([["editor.autosave", true]]));
check("a setting that was not there comes with its comment", !without.includes("Save files automatically") && /\n\n  \/\/ Save files automatically.*\n  "editor\.autosave": true/.test(back) && readSettingsText(back).problems.length === 0);
const bare = editSettingsText(fresh.replace(/.*"editor\.autosave".*\n/, ""), new Map<string, unknown>([["editor.autosave", true]]));
check("and not with a second one when the comment stayed", bare.split("Save files automatically").length === 2);
const listed = editSettingsText(fresh, new Map<string, unknown>([["instruments.shown", ["clock", "host"]], ["shortcuts", { progress: "Mod+J" }]]));
check("a list stays on one line", listed.includes('"instruments.shown": ["clock", "host"],'));
check("an object can be changed", same(readSettingsText(listed).values.get("shortcuts"), { progress: "Mod+J" }) && !readSettingsText(listed).broken);
check("an edit that changes nothing leaves the text alone", editSettingsText(mine, new Map([["editor.autosave", true]])) === mine);
check("an unknown setting is reported, by line", readSettingsText(mine).problems[0]?.line === 4);

const wrong = readSettingsText('{\n  "editor.autosave": "yes",\n  "sidebar.rowHeight": 900\n}');
check("a wrong value is reported and not used", wrong.problems.length === 2 && wrong.values.size === 0 && !wrong.broken && wrong.present.size === 2);
const broken = readSettingsText('{\n  "editor.autosave": true\n  "sidebar.rowHeight": 30\n}');
check("a missing comma is a broken file, with its line", broken.broken && broken.problems[0]?.line === 3);
check("an empty file is not broken", !readSettingsText(" \n").broken);
check("a list is not settings", readSettingsText("[]").broken);
const at = findSetting(fresh, "editor.autosave");
check("a setting can be found in the text", !!at && fresh.slice(at.start, at.end) === '"editor.autosave": true');

if (failed) {
  console.error(`${failed} failed`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log("all passed");
}
