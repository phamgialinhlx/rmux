/**
 * Desktop → phone sync, the merge (`ui/src/lib/mobile-sync.ts`).
 *
 *     node --experimental-strip-types ui/mobile-sync-check.ts
 *
 * Every rule here guards a silent failure: a replaced `local` server points the
 * phone at the wrong machine, a dropped phone-made session hides work the
 * operator just started, and a removed row that comes back on the next poll
 * makes "Remove from this list" a control that does nothing.
 */
import {
  daemonName,
  EMPTY_MEMORY,
  hiddenKey,
  isSyncDoc,
  loadHidden,
  loadMemory,
  mergeSync,
  saveMemory,
  setHidden,
  type SyncDoc,
} from "./src/lib/mobile-sync.ts";
import { reattachName } from "./src/lib/workspace-model.ts";

export function run(log: (line: string) => void): boolean {
  let failures = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    if (!ok) failures += 1;
    log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  — ${detail}`}`);
  };

  const SEP = "\u0000";
  const DEV = ["ssh", "devbox", "dev", ""].join(SEP);
  const VPN = ["ssh", "vpnbox", "", ""].join(SEP);
  const pDev = { id: `${DEV}${SEP}/srv/app`, serverId: DEV, folder: "/srv/app", label: "app" };
  const pLocal = { id: `local${SEP}/w/api`, serverId: "local", folder: "/w/api", label: "api" };
  const pVpn = { id: `${VPN}${SEP}/opt/x`, serverId: VPN, folder: "/opt/x", label: "x" };

  const phone = {
    servers: [
      { id: "local", target: {} },
      { id: DEV, target: { host: "devbox", user: "dev" } },
    ],
    projects: [pLocal, pDev],
    sessions: [
      // created on the phone (no hostName, never synced)
      { id: "session-mine", projectId: pLocal.id, kind: "claude", name: "mine", skipPermissions: true },
      // adopted by the live poll (hostName set)
      { id: "session-adopted", projectId: pDev.id, kind: "claude", name: "claude-session-desk", hostName: "claude-session-desk" },
      // seeded with the desktop's id, phone-side wake counter
      { id: "session-shared", projectId: pDev.id, kind: "claude", name: "old name", wakes: 3, hibernated: true },
    ],
  };

  const doc: SyncDoc = {
    version: 1,
    pushedAt: 1_700_000_000_000,
    from: "laptop",
    laptopOnly: 2,
    servers: [
      { id: "local", target: { host: "web-host-alias" } },
      { id: DEV, target: { host: "devbox", user: "SOMEONE-ELSE" } },
      { id: VPN, target: { host: "vpnbox" }, label: "vpnbox" },
    ],
    projects: [pDev, { ...pLocal, label: "api (desktop)" }, pVpn],
    sessions: [
      { id: "session-desk", projectId: pDev.id, kind: "claude", name: "Desk work", modelProfile: "p-kimi" },
      { id: "session-shared", projectId: pDev.id, kind: "claude", name: "new name", modelProfile: "p-glm" },
      { id: "term-vpn", projectId: pVpn.id, kind: "terminal", name: "shell" },
      // the desktop adopted the phone's own session under another id
      { id: "session-deskcopy", projectId: pLocal.id, kind: "claude", name: "copy", hostName: "claude-session-mine" },
    ],
  };

  check("a well-formed document is accepted", isSyncDoc(doc));
  check("version 2 is refused", !isSyncDoc({ ...doc, version: 2 }));
  check("a document without sessions is refused", !isSyncDoc({ ...doc, sessions: undefined }));
  check("null is refused", !isSyncDoc(null));

  check(
    "daemonName mirrors reattachName for every kind",
    ["claude", "pi", "codex", "dsh", "terminal"].every((kind) => {
      const s = { id: "x-1", kind: kind as "claude", hostName: undefined };
      return daemonName(s) === reattachName(s) && daemonName({ ...s, hostName: "h" }) === reattachName({ ...s, hostName: "h" });
    }),
  );

  const r = mergeSync(phone, doc, EMPTY_MEMORY);
  const local = r.servers.find((s) => s.id === "local");
  check("local is never replaced", JSON.stringify(local?.target) === "{}", JSON.stringify(local));
  check("an existing server is not replaced", (r.servers.find((s) => s.id === DEV)?.target as { user?: string }).user === "dev");
  check("a new server is added by id", r.servers.some((s) => s.id === VPN));
  check("a project's synced label wins", r.projects.find((p) => p.id === pLocal.id)?.label === "api (desktop)");
  check("a new project is added", r.projects.some((p) => p.id === pVpn.id));
  check("a new session is added", r.sessions.some((s) => s.id === "session-desk") && r.added.includes("session-desk"));
  const shared = r.sessions.find((s) => s.id === "session-shared");
  check("a synced name wins", shared?.name === "new name");
  check("a synced model profile wins", shared?.modelProfile === "p-glm");
  check("the phone's wake counter survives", shared?.wakes === 3);
  check("the phone's hibernated mirror survives", shared?.hibernated === true);
  check("the adopted duplicate is dropped", !r.sessions.some((s) => s.id === "session-adopted") && r.dropped.includes("session-adopted"));
  check("a phone-made session is never dropped", r.sessions.some((s) => s.id === "session-mine") && !r.dropped.includes("session-mine"));
  check("…and its synced twin is skipped instead", !r.sessions.some((s) => s.id === "session-deskcopy"));
  check("the phone-made session keeps its own fields", r.sessions.find((s) => s.id === "session-mine")?.skipPermissions === true);
  check("memory records the synced ids", ["session-desk", "session-shared", "term-vpn"].every((id) => r.memory.sessions.includes(id)));
  check("memory never claims a phone-made id", !r.memory.sessions.includes("session-mine"));
  check("memory keeps the laptop-only count", r.memory.laptopOnly === 2 && r.memory.from === "laptop");
  check("the merge reports a change", r.changed);
  check("the input is not mutated", phone.sessions.length === 3 && phone.sessions[2]!.name === "old name");

  // Idempotent: the same document again changes nothing.
  const again = mergeSync(r, doc, r.memory);
  check("the same document twice is a no-op", !again.changed && again.dropped.length === 0, JSON.stringify(again.dropped));

  // A later document without session-desk and without the vpn server.
  const later: SyncDoc = {
    ...doc,
    servers: doc.servers.filter((s) => s.id !== VPN),
    projects: doc.projects.filter((p) => p.id !== pVpn.id),
    sessions: doc.sessions.filter((s) => s.id !== "session-desk" && s.id !== "term-vpn"),
  };
  const gone = mergeSync(r, later, r.memory);
  check("a synced session that disappears leaves the list", !gone.sessions.some((s) => s.id === "session-desk") && gone.dropped.includes("session-desk"));
  check("a phone-made session never leaves because of a document", gone.sessions.some((s) => s.id === "session-mine"));
  check("an emptied synced project goes with it", !gone.projects.some((p) => p.id === pVpn.id));
  check("an emptied synced server goes with it", !gone.servers.some((s) => s.id === VPN));
  check("local survives every document", gone.servers.some((s) => s.id === "local"));
  // A server the phone added itself is never removed by sync.
  const phoneServer = { id: ["ssh", "mine", "", ""].join(SEP), target: { host: "mine" } };
  const withMine = mergeSync({ ...gone, servers: [...gone.servers, phoneServer] }, later, gone.memory);
  check("a server the phone added is never removed", withMine.servers.some((s) => s.id === phoneServer.id));

  // A row the operator removed stays removed.
  const hidden = new Set([hiddenKey(DEV, "claude-session-desk")]);
  const h = mergeSync(phone, doc, EMPTY_MEMORY, hidden);
  check("a hidden daemon is not re-added by sync", !h.sessions.some((s) => s.id === "session-desk"));

  // A project on a server the phone cannot name is skipped, with its sessions.
  const orphan = mergeSync(phone, { ...doc, servers: [], projects: [pVpn], sessions: [doc.sessions[2]!] }, EMPTY_MEMORY);
  check("a project on an unknown server is skipped", !orphan.projects.some((p) => p.id === pVpn.id) && !orphan.sessions.some((s) => s.id === "term-vpn"));

  // ── storage ───────────────────────────────────────────────────────────────
  const mem = new Map<string, string>();
  const fake = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  saveMemory(r.memory, fake);
  check("memory round-trips", loadMemory(fake).sessions.join() === r.memory.sessions.join());
  mem.set("rmux.mobile.sync", "{not json");
  check("corrupt memory reads as empty", loadMemory(fake).sessions.length === 0);
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } };
  check("unreadable storage reads as empty", loadMemory(broken).sessions.length === 0 && loadHidden(broken).size === 0);
  let threw = false;
  try {
    saveMemory(r.memory, broken);
    setHidden("k", true, broken);
  } catch {
    threw = true;
  }
  check("unwritable storage never throws", !threw);
  setHidden("a", true, fake);
  setHidden("b", true, fake);
  setHidden("a", false, fake);
  check("hide and unhide", [...loadHidden(fake)].join() === "b");
  for (let i = 0; i < 400; i++) setHidden(`k${i}`, true, fake);
  check("the hidden set is bounded", loadHidden(fake).size <= 300 && loadHidden(fake).has("k399"));

  log("");
  log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
  return failures === 0;
}

if (typeof window === "undefined") {
  const ok = run((line) => console.log(line));
  if (!ok) (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
}
