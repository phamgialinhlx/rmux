/**
 * The desktop's half of hibernation: which sessions it marks hibernated (only
 * on the server that reported them, never one this window is attached to), and
 * that opening or waking one clears the mark and starts its pane afresh.
 *
 *     pnpm exec vite build --ssr "$PWD/ui/hibernate-check.ts" \
 *       --outDir "$PWD/node_modules/.cache/hibernate-check" --emptyOutDir
 *     node node_modules/.cache/hibernate-check/hibernate-check.js
 */
export {};

const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
const { useWorkspace } = await import("./src/lib/workspace.ts");
const { makeProject } = await import("./src/lib/workspace-model.ts");
const { normalizeLayout } = await import("./src/lib/layout-tree.ts");

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failures++;
};

const S = "ssh\u0000box\u0000\u0000";
const T = "ssh\u0000other\u0000\u0000";
const a = makeProject(S, "/home/u/a");
const b = makeProject(T, "/srv");
const sessions = [
  { id: "c1", projectId: a.id, kind: "claude" as const, name: "one", hostName: "claude-one" },
  { id: "c2", projectId: a.id, kind: "claude" as const, name: "two", hostName: "claude-two" },
  { id: "far", projectId: b.id, kind: "claude" as const, name: "far", hostName: "claude-one" },
];
let n = 0;
const mint = (p: string) => `${p}-t${++n}`;
const servers = [{ id: S }, { id: T }];
const layout = normalizeLayout({ activeProject: a.id, projects: {} }, { servers, projects: [a, b], sessions } as never, mint as never);
useWorkspace.setState({ servers: servers as never, projects: [a, b], sessions, layout, live: { c2: "pty-2" } } as never);
const get = (id: string) => useWorkspace.getState().sessions.find((s) => s.id === id)!;

useWorkspace.getState().markHibernated(S, ["claude-one", "claude-two"]);
check("a session the host reports hibernated is marked", get("c1").hibernated === true);
check("one this window is attached to is not", !get("c2").hibernated);
check("the same name on another server is untouched", !get("far").hibernated);

useWorkspace.getState().markHibernated(S, []);
check("woken elsewhere: the mark clears", !get("c1").hibernated);

useWorkspace.getState().markHibernated(S, ["claude-one"]);
const before = get("c1").wakes ?? 0;
useWorkspace.getState().activate("c1");
check("opening it wakes it", !get("c1").hibernated);
check("…and starts its pane afresh", (get("c1").wakes ?? 0) === before + 1);

const again = get("c2").wakes ?? 0;
useWorkspace.getState().wakeSession("c2");
check("waking a session that is not hibernated does nothing", (get("c2").wakes ?? 0) === again);

console.log(failures ? `\n${failures} FAILED` : "\nALL CHECKS PASSED");
if (failures) (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
