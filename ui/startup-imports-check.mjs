// Fails if opening the app would load the code editor.
//
//   node ui/startup-imports-check.mjs
//
// Monaco is two thirds of the app's JavaScript and only the files pane, the git
// pane and coloured code blocks use it, so those load it on first use
// (`components/LazyPanes.tsx`). One ordinary `import` from anything in the
// startup path undoes that, and nothing looks wrong: the app only gets heavier.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const src = join(fileURLToPath(new URL(".", import.meta.url)), "src");
const LAZY = /^monaco-editor(\/|$)/;
// Static imports and re-exports only, at the start of a statement. `import type`
// is erased, and `import("…")` is the thing this check exists to keep.
const statics = /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\bfrom\s*)?["']([^"']+)["']/gm;

const resolve = (from, spec) =>
  ["", ".ts", ".tsx", ".mjs", "/index.ts", "/index.tsx"].map((ext) => join(dirname(from), spec) + ext).find((p) => /\.\w+$/.test(p) && existsSync(p));

/** Shortest chain of files from `entry` to a static import of Monaco, or null. */
function chainToEditor(entry) {
  const queue = [[entry]];
  const seen = new Set([entry]);
  for (const chain of queue) {
    const file = chain.at(-1);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(statics)) {
      if (LAZY.test(spec)) return { chain: [...chain, spec], seen };
      const next = spec.startsWith(".") && /\.[mt]?[jt]sx?$/.test(resolve(file, spec) ?? "") && resolve(file, spec);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push([...chain, next]);
      }
    }
  }
  return { chain: null, seen };
}

const show = (chain) => chain.map((p) => (p.startsWith(src) ? relative(src, p) : p)).join(" -> ");

// Is the walk looking at anything? The files pane must reach the editor.
if (!chainToEditor(join(src, "components", "FilesPane.tsx")).chain) {
  console.error("FAIL  FilesPane no longer reaches monaco-editor — is this check following imports correctly?");
  process.exit(1);
}
const { chain, seen } = chainToEditor(join(src, "boot.tsx"));
if (chain) {
  console.error(`FAIL  the editor loads with the app: ${show(chain)}\n      import the pane from components/LazyPanes instead.`);
  process.exit(1);
}
if (seen.size < 100) {
  console.error(`FAIL  only ${seen.size} files reached from boot.tsx — is this check following imports correctly?`);
  process.exit(1);
}
console.log(`PASS  ${seen.size} files load with the app; none of them imports monaco-editor`);
