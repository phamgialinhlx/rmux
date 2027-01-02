/**
 * `settings.json` as text: reading it, and changing single values in it while
 * keeping the operator's comments, order and unknown keys. The parser is the one
 * VS Code uses, so what it accepts (comments, trailing commas) is familiar.
 */
import { applyEdits, findNodeAtLocation, modify, parseTree, getNodeValue, printParseErrorCode, type ParseError } from "jsonc-parser";

import { SETTINGS, accepts, expects, type Setting } from "./settings-registry.ts";

export type SettingsText = {
  /** Valid values, by key. A key that is absent or invalid is not here. */
  values: Map<string, unknown>;
  /** Keys present in the file at all. */
  present: Set<string>;
  problems: { line: number; message: string }[];
  /** It could not be parsed, so nothing in it may be used or rewritten. */
  broken: boolean;
};

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

const MISTAKES: Record<string, string> = {
  CommaExpected: "a comma is missing",
  ColonExpected: "a colon is missing",
  PropertyNameExpected: "a setting name in double quotes is missing",
  ValueExpected: "a value is missing",
  CloseBraceExpected: "the closing } is missing",
  CloseBracketExpected: "the closing ] is missing",
  InvalidSymbol: "this is not a value; text needs double quotes",
  EndOfFileExpected: "there is something after the closing }",
  UnexpectedEndOfString: "a closing quote is missing",
  UnexpectedEndOfComment: "a comment is not closed",
};

export function readSettingsText(text: string): SettingsText {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  const out: SettingsText = { values: new Map(), present: new Set(), problems: [], broken: false };
  // An empty file is an empty object, not a mistake.
  if (!root && !text.trim()) return out;
  if (errors.length || root?.type !== "object") {
    const first = errors[0];
    const code = first ? printParseErrorCode(first.error) : "";
    out.broken = true;
    out.problems.push({ line: lineAt(text, first?.offset ?? 0), message: first ? (MISTAKES[code] ?? code) : "the file must be one { } object" });
    return out;
  }
  const known = new Map(SETTINGS.map((s) => [s.key, s]));
  for (const property of root.children ?? []) {
    const [name, node] = property.children ?? [];
    if (!name || !node) continue;
    const key = String(name.value);
    const setting = known.get(key);
    out.present.add(key);
    if (!setting) {
      out.problems.push({ line: lineAt(text, name.offset), message: `rmux has no setting called ${key}` });
      continue;
    }
    const value = getNodeValue(node) as unknown;
    if (accepts(setting.type, value)) out.values.set(key, value);
    else {
      out.values.delete(key);
      out.problems.push({ line: lineAt(text, name.offset), message: `${key} should be ${expects(setting.type)}` });
    }
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Lists on one line, objects one entry per line. */
function written(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
  return JSON.stringify(value, null, 2).replaceAll("\n", "\n  ");
}

/** The comment above a setting. */
function explained(setting: Setting): string[] {
  const { type } = setting;
  const lines = [`  // ${setting.group ? `${setting.group}: ` : ""}${setting.label}. ${setting.hint}`];
  if (type.kind === "set") lines.push(`  // Any of: ${type.options.map((o) => o.value).join(", ")}.`);
  if (type.kind === "choice") lines.push(`  // One of: ${type.options.map((o) => JSON.stringify(o.value)).join(", ")}.`);
  return lines;
}

/** `text` with these settings changed, and nothing else. */
export function editSettingsText(text: string, changes: Map<string, unknown>): string {
  let out = text.trim() ? text : "{\n}\n";
  for (const [key, value] of changes) {
    const root = parseTree(out, [], { allowTrailingComma: true });
    const node = root && findNodeAtLocation(root, [key]);
    if (node) {
      // Replaced in place: the library would also re-wrap a list over many lines.
      if (!same(getNodeValue(node), value)) out = applyEdits(out, [{ offset: node.offset, length: node.length, content: written(value) }]);
      continue;
    }
    out = applyEdits(out, modify(out, [key], value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } }));
    // Explained like the rest, unless its comment outlived a deleted line.
    const setting = SETTINGS.find((s) => s.key === key);
    const added = findSetting(out, key);
    if (!setting || !added) continue;
    const comment = explained(setting);
    const line = out.lastIndexOf("\n", added.start) + 1;
    if (line > 0 && !out.includes(comment[0]!)) out = `${out.slice(0, line)}\n${comment.join("\n")}\n${out.slice(line)}`;
  }
  return out;
}

/** A complete new file: every setting, what it does, and its value now. */
export function newSettingsText(valueOf: (setting: Setting) => unknown): string {
  const lines = [
    "// rmux settings. This file and the Settings window always show the same values:",
    "// change either one and the other follows. Your own comments are kept.",
    "// Colours are in the themes folder next to this file, and your own styles in rmux.css.",
    "{",
  ];
  SETTINGS.forEach((setting, i) => {
    if (i > 0) lines.push("");
    lines.push(...explained(setting));
    lines.push(`  ${JSON.stringify(setting.key)}: ${written(valueOf(setting))}${i < SETTINGS.length - 1 ? "," : ""}`);
  });
  return `${lines.join("\n")}\n}\n`;
}

/** Where a setting's name starts and ends, to select it in an editor. */
export function findSetting(text: string, key: string): { start: number; end: number } | null {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const node = root && findNodeAtLocation(root, [key]);
  const property = node?.parent;
  return property ? { start: property.offset, end: property.offset + property.length } : null;
}
