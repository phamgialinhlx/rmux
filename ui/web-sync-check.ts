/**
 * The desktop → rmux-web sync document (`src/lib/web-sync-model.ts`).
 *
 *     node --experimental-strip-types ui/web-sync-check.ts
 *
 * The phone trusts this document to describe the desktop's sessions on
 * machines it can reach. A wrong remap is silent: the web host's sessions
 * point at a server called by its desktop id, which on the web host is a
 * second ssh hop to itself, or the laptop's shells are listed and fail to open.
 */
import { buildSyncDoc, syncFingerprint } from "./src/lib/web-sync-model.ts";
import { makeProject, projectId, serverId } from "./src/lib/workspace-model.ts";

export function run(log: (line: string) => void): boolean {
  let failures = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    if (!ok) failures += 1;
    log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  — ${detail}`}`);
  };

  const webTarget = { host: "contabo2", user: "anh" };
  const otherTarget = { host: "192.168.1.5", user: "root", port: 2222, identity: "/Users/me/.ssh/work_ed25519" };
  const WEB = serverId(webTarget);
  const OTHER = serverId(otherTarget);

  const onWeb = makeProject(WEB, "/home/anh/app");
  const onOther = makeProject(OTHER, "/srv/api");
  const onLaptop = makeProject("local", "/Users/me/code");

  // A store-shaped object: persisted arrays plus the runtime maps beside them.
  const state = {
    servers: [
      { id: "local", target: {} },
      { id: WEB, target: webTarget },
      { id: OTHER, target: otherTarget },
    ],
    projects: [onWeb, onOther, onLaptop],
    sessions: [
      { id: "c1", projectId: onWeb.id, kind: "claude" as const, name: "web claude", hostName: "claude-c1" },
      { id: "term-1", projectId: onOther.id, kind: "terminal" as const, name: "shell" },
      { id: "c2", projectId: onLaptop.id, kind: "claude" as const, name: "laptop one" },
      { id: "term-2", projectId: onLaptop.id, kind: "terminal" as const, name: "laptop two" },
    ],
    runtime: { c1: { status: "working" } },
    live: { c1: "handle-7" },
    buffers: {},
  };

  const doc = buildSyncDoc(state, WEB, "desktop", 1_700_000_000_000);

  check("version 1, pushedAt and from carried", doc.version === 1 && doc.pushedAt === 1_700_000_000_000 && doc.from === "desktop");

  const web = doc.servers.find((s) => s.id === "local");
  check("the web host becomes \"local\" with target {}", !!web && JSON.stringify(web.target) === "{}", JSON.stringify(doc.servers));
  check("no server keeps the web host's desktop id", !doc.servers.some((s) => s.id === WEB));
  check("exactly one \"local\" server (the laptop's is gone)", doc.servers.filter((s) => s.id === "local").length === 1);

  const other = doc.servers.find((s) => s.id === OTHER);
  check("another server is kept by its own id", !!other && other.target.host === "192.168.1.5" && other.target.port === 2222);
  check("a laptop key path is not sent", !!other && !("identity" in other.target));

  const webProject = doc.projects.find((p) => p.folder === "/home/anh/app");
  check(
    "the web host's project is on \"local\", id re-derived",
    !!webProject && webProject.serverId === "local" && webProject.id === projectId("local", "/home/anh/app"),
    JSON.stringify(webProject),
  );
  const c1 = doc.sessions.find((s) => s.id === "c1");
  check("its session follows the new project id", !!c1 && !!webProject && c1.projectId === webProject.id);
  check("session fields pass through", !!c1 && c1.hostName === "claude-c1" && c1.name === "web claude");

  const t1 = doc.sessions.find((s) => s.id === "term-1");
  check("another server's session is untouched", !!t1 && t1.projectId === onOther.id);

  check("the laptop's project is excluded", !doc.projects.some((p) => p.serverId === "local" && p.folder === "/Users/me/code"));
  check("the laptop's sessions are excluded", !doc.sessions.some((s) => s.id === "c2" || s.id === "term-2"));
  check("…and counted in laptopOnly", doc.laptopOnly === 2, String(doc.laptopOnly));

  const keys = Object.keys(doc).sort().join(",");
  check(
    "only the envelope's keys — no runtime state",
    keys === "from,laptopOnly,projects,pushedAt,servers,sessions,version",
    keys,
  );
  const text = JSON.stringify(doc);
  check("runtime values never appear", !text.includes("handle-7") && !text.includes("working"));

  const later = buildSyncDoc(state, WEB, "desktop", 1_700_000_999_999);
  check("the fingerprint ignores pushedAt", syncFingerprint(doc) === syncFingerprint(later));
  const changed = buildSyncDoc(
    { ...state, sessions: [...state.sessions, { id: "c3", projectId: onOther.id, kind: "claude" as const, name: "new" }] },
    WEB,
    "desktop",
    1,
  );
  check("…and sees a new session", syncFingerprint(doc) !== syncFingerprint(changed));
  check("the input is not mutated", state.projects[0]!.serverId === WEB && state.sessions[0]!.projectId === onWeb.id);

  log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
  return failures === 0;
}

if (typeof window === "undefined") {
  const ok = run((line) => console.log(line));
  if (!ok) (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
}
