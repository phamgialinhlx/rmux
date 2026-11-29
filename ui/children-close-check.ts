/**
 * An ended child's pane closes by itself (`children-watch.ts` `closeEnded`):
 * only after the host has stopped listing it on **two** reads in a row, only
 * by detaching (never anything that ends work), and a child that reappears on
 * the second read stays.
 *
 *     pnpm exec vite build --ssr "$PWD/ui/children-close-check.ts" \
 *       --outDir "$PWD/node_modules/.cache/children-close-check" --emptyOutDir
 *     node node_modules/.cache/children-close-check/children-close-check.js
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
const { ingestChildren } = await import("./src/lib/children-watch.ts");

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failures++;
};

const S = "ssh\u0000box\u0000\u0000";
const a = makeProject(S, "/home/u/a");
const sessions = [
  { id: "parent", projectId: a.id, kind: "claude" as const, name: "parent", hostName: "claude-parent" },
  { id: "kid1", projectId: a.id, kind: "claude" as const, name: "qa", hostName: "claude-kid1", parentId: "parent" },
  { id: "kid2", projectId: a.id, kind: "claude" as const, name: "ops", hostName: "claude-kid2", parentId: "parent" },
];
let n = 0;
const mint = (p: string) => `${p}-t${++n}`;
const servers = [{ id: S }];
const layout = normalizeLayout({ activeProject: a.id, projects: {} }, { servers, projects: [a], sessions } as never, mint as never);

const killed: string[] = [];
const detached: string[] = [];
const realDetach = useWorkspace.getState().detachSession;
useWorkspace.setState({
  servers: servers as never,
  projects: [a],
  sessions,
  layout,
  removeSession: (id: string) => void killed.push(`removeSession:${id}`),
  detachSession: (id: string) => {
    detached.push(id);
    realDetach(id);
  },
} as never);
mem.set("rmux.children.seen", JSON.stringify({ [S]: ["claude-kid1", "claude-kid2"] }));

const row = (session: string) => ({ session, parent: "claude-parent", kind: "claude", cwd: "/home/u/a", name: session, createdAt: 0 });
const has = (id: string) => useWorkspace.getState().sessions.some((s) => s.id === id);

ingestChildren(S, [row("claude-kid1"), row("claude-kid2")]);
check("both live: nothing closes", has("kid1") && has("kid2") && detached.length === 0);

ingestChildren(S, [row("claude-kid2")]);
check("first read without kid1: it stays (one read is not proof)", has("kid1") && detached.length === 0);

ingestChildren(S, [row("claude-kid2")]);
check("second read without kid1: its pane closes", !has("kid1") && detached.join() === "kid1");
check("the other child is untouched", has("kid2"));

ingestChildren(S, []);
ingestChildren(S, [row("claude-kid2")]);
check("a child missing once, then back, stays", has("kid2") && detached.join() === "kid1");

check("the parent is never touched", has("parent"));
check("closing only detaches — nothing that ends work was called", killed.length === 0);

console.log(failures ? `\n${failures} FAILED` : "\nALL CHECKS PASSED");
if (failures) (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
