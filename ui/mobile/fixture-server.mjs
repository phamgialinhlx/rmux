/**
 * A fake rmux-web for the mobile bundle's dev server — **dev and checks only**.
 *
 * Enabled by `RMUX_MOBILE_FIXTURE=1` (`pnpm dev:mobile:fixture`), it answers the
 * same wire protocol `crates/rmux-web` speaks (`docs/rmux-web.md` › "Wire
 * protocol (web)"): `GET /api/seed`, `POST /api/invoke/<cmd>` and the `/api/ws`
 * stream with its `hello`, events and channel frames. So the real `bridge.ts`,
 * status watch, transcript reader and terminal attach all run unmodified, against
 * canned data, with no host, no Claude and nothing sent anywhere.
 *
 * It exists so renderlint (`renderlint.mobile.config.mjs`) and screenshots are
 * deterministic. It is never part of a build: `vite build` does not run
 * `configureServer`, and nothing in `ui/src` imports this file.
 *
 * Every name, folder and URL in here is invented. Do not put a real host in it —
 * this repository is public.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SEP = "\u0000";
const LOCAL = { id: "local", target: {} };
const DEVBOX = { id: ["ssh", "devbox", "dev", ""].join(SEP), target: { host: "devbox", user: "dev" } };

const projectId = (server, folder) => [server.id, folder].join(SEP);
const P_API = { id: projectId(LOCAL, "/home/dev/projects/billing-api"), serverId: LOCAL.id, folder: "/home/dev/projects/billing-api", label: "billing-api" };
const P_WEB = { id: projectId(LOCAL, "/home/dev/projects/storefront"), serverId: LOCAL.id, folder: "/home/dev/projects/storefront", label: "storefront" };
const P_SRV = { id: projectId(DEVBOX, "/srv/app"), serverId: DEVBOX.id, folder: "/srv/app", label: "app" };

/** Fixture sessions. `status` drives both the pushed `claude-status` events and
 *  what the screen poll (`claude_state`) reports, so the two never disagree. */
export const SESSIONS = [
  { id: "session-login", projectId: P_API.id, kind: "claude", name: "Fix the login redirect loop", resume: "conv-login", status: "idle", conversation: "long" },
  { id: "session-blocked", projectId: P_API.id, kind: "claude", name: "Rotate the webhook signing secret", resume: "conv-blocked", status: "waiting", conversation: "blocked" },
  { id: "pisession-parser", projectId: P_WEB.id, kind: "pi", name: "Refactor the price parser", status: "busy", conversation: "short" },
  { id: "codexsession-tests", projectId: P_WEB.id, kind: "codex", name: "Migrate tests to vitest", status: null, conversation: "empty" },
  { id: "term-shell", projectId: P_API.id, kind: "terminal", name: "shell" },
  { id: "term-logs", projectId: P_API.id, kind: "terminal", name: "tail -f logs/app.log" },
  {
    id: "session-deploy",
    projectId: P_SRV.id,
    kind: "claude",
    name: "Investigate why the deployment pipeline invalidates the whole CDN cache on every release",
    resume: "conv-deploy",
    status: "idle",
    conversation: "short",
  },
];

/** A server only the laptop can reach — `host_sessions` fails for it. */
const VPNBOX = { id: ["ssh", "vpnbox", "", ""].join(SEP), target: { host: "vpnbox" } };
const P_VPN = { id: projectId(VPNBOX, "/opt/ledger"), serverId: VPNBOX.id, folder: "/opt/ledger", label: "ledger" };

/** A session the desktop started on devbox, known to the phone only through sync. */
const DESK_ONLY = { id: "session-deskonly", projectId: P_SRV.id, kind: "claude", name: "Bump the base image to bookworm", resume: "conv-desk" };

/**
 * What `GET /api/sync` answers: the desktop's pushed workspace. It renames a
 * seeded session, adds one, adds a server the web host cannot reach, and
 * carries the desktop's own adoption of `claude-session-livenew` — so the
 * phone's adopted copy of that daemon must drop out of the list.
 */
function syncDoc() {
  return {
    version: 1,
    pushedAt: Date.UTC(2026, 10, 13, 9, 55),
    from: "dev-laptop",
    laptopOnly: 2,
    servers: [LOCAL, DEVBOX, VPNBOX],
    projects: [P_API, P_SRV, P_VPN],
    sessions: [
      { id: "session-deploy", projectId: P_SRV.id, kind: "claude", name: "CDN cache invalidation (renamed on the desktop)", resume: "conv-deploy", renamed: true },
      DESK_ONLY,
      { id: "session-deskadopt", projectId: P_API.id, kind: "claude", name: "Add rate limits to the export endpoint", hostName: "claude-session-livenew", renamed: true },
      { id: "term-vpn", projectId: P_VPN.id, kind: "terminal", name: "psql" },
    ],
  };
}

// ── a small fake filesystem, for the new-session folder step ────────────────
const DIRS = new Map([
  ["/", ["home", "srv", "opt", "tmp"]],
  ["/home", ["dev"]],
  ["/home/dev", ["projects", ".config", "notes", "scratch"]],
  ["/home/dev/projects", ["billing-api", "storefront", "infra", "design-system", "data-pipeline", "mobile-app", "docs-site", "experiments"]],
  ["/home/dev/projects/billing-api", ["src", "test", "node_modules", ".git"]],
  ["/home/dev/projects/storefront", ["src", "public"]],
  ["/srv", ["app"]],
  ["/srv/app", ["releases", "shared"]],
]);
const listDir = (path) => {
  const names = DIRS.get(path);
  if (!names) throw new Error(`cannot open directory ${path}: No such file or directory`);
  return names.map((name) => ({ name, kind: "directory", size: 0, modified: 0 }));
};
const joinPath = (parent, name) => (parent === "/" ? `/${name}` : `${parent}/${name}`);
const parentOf = (path) => (path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/");

let autoHours = 24;
/** Daemon names hibernated through the fixture, so `host_sessions` reports them. */
const asleep = new Set();
const never = new Set();
let metricsTick = 0;

function overview(target) {
  const local = !target.host;
  const sessions = (local
    ? [
        { session: "claude-session-login", alias: "Fix the login redirect loop", kind: "claude", status: "idle", idleSeconds: 5400, memory: 612 * 1024 ** 2, cpu: 0.4, attached: false, cwd: P_API.folder },
        { session: "claude-session-blocked", alias: "Rotate the webhook signing secret", kind: "claude", status: "waiting", idleSeconds: null, memory: 488 * 1024 ** 2, cpu: 1.2, attached: true, cwd: P_API.folder },
        { session: "pi-pisession-parser", alias: null, kind: "pi", status: "busy", idleSeconds: null, memory: 1.4 * 1024 ** 3, cpu: 38, attached: false, cwd: P_WEB.folder },
        { session: "term-shell", alias: "shell", kind: "terminal", status: "unknown", idleSeconds: null, memory: 12 * 1024 ** 2, cpu: 0, attached: false, cwd: P_API.folder },
        { session: "claude-session-orphan", alias: "Old migration experiment", kind: "claude", status: "idle", idleSeconds: 86400 * 3, memory: 902 * 1024 ** 2, cpu: 0, attached: false, cwd: "/home/dev/projects/experiments" },
      ]
    : [{ session: "claude-session-deploy", alias: null, kind: "claude", status: "idle", idleSeconds: 900, memory: 530 * 1024 ** 2, cpu: 0.1, attached: false, cwd: "/srv/app" }]
  ).map((s) => ({ pid: 4200, ageSeconds: 7200, hibernatable: s.kind !== "terminal", never: never.has(s.session), ...s }));
  return {
    sessions,
    hibernated: local
      ? [{ session: "codex-codexsession-old", alias: "Port the CLI to clap 4", kind: "codex", cwd: P_WEB.folder, hibernatedAt: Math.floor(Date.now() / 1000) - 7200, memory: 760 * 1024 ** 2, reason: "auto", never: false }]
      : [],
    auto: { afterHours: autoHours, never: [...never] },
    host: { memTotal: 32 * 1024 ** 3, memAvailable: 19.5 * 1024 ** 3 },
    sessionMemory: sessions.reduce((n, s) => n + (s.memory ?? 0), 0),
  };
}

/** The daemon name rmux attaches a fixture session by (`reattachName`). */
const daemonName = (s) => (s.kind === "terminal" ? s.id : `${s.kind}-${s.id}`);

/**
 * `host_sessions` for a target: the fixture sessions on that server, plus one
 * the desktop started after the seed was written — so the live list has
 * something to adopt — named by its host alias.
 */
function hostSessions(target) {
  if (target.host === "vpnbox") throw new Error("ssh: connect to host vpnbox port 22: Network is unreachable");
  if (target.host && target.host !== "devbox") throw new Error(`ssh: Could not resolve hostname ${target.host}: Name or service not known`);
  const server = target.host ? DEVBOX : LOCAL;
  const folders = new Map([P_API, P_WEB, P_SRV].map((p) => [p.id, p]));
  const rows = SESSIONS.filter((s) => folders.get(s.projectId)?.serverId === server.id).map((s) => ({
    name: daemonName(s),
    alias: null,
    pid: 4000,
    ageSeconds: 600,
    attached: false,
    command: s.kind === "terminal" ? "bash" : `CLAUDE_CODE_NO_FLICKER=1 ${s.kind} --resume ${s.resume ?? "x"}`,
    memory: null,
    cpu: null,
    cwd: folders.get(s.projectId)?.folder ?? null,
  }));
  if (server === DEVBOX) {
    rows.push({
      name: daemonName(DESK_ONLY),
      alias: null,
      pid: 4300,
      ageSeconds: 120,
      attached: false,
      command: "CLAUDE_CODE_NO_FLICKER=1 claude --resume conv-desk",
      memory: null,
      cpu: null,
      cwd: P_SRV.folder,
    });
  }
  if (server === LOCAL) {
    rows.push({
      name: "claude-session-livenew",
      alias: "Add rate limits to the export endpoint",
      pid: 4100,
      ageSeconds: 30,
      attached: false,
      command: "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 CLAUDE_CODE_DISABLE_MOUSE=1 claude --resume conv-live",
      memory: null,
      cpu: null,
      cwd: P_API.folder,
    });
  }
  return rows;
}

function seed() {
  const workspace = {
    version: 3,
    servers: [LOCAL, DEVBOX],
    projects: [P_API, P_WEB, P_SRV],
    sessions: SESSIONS.map(({ id, projectId: p, kind, name, resume }) => ({ id, projectId: p, kind, name, ...(resume ? { resume } : {}) })),
    panes: [],
    activeSession: null,
    openPaths: {},
    activePath: {},
  };
  return { keys: { "rmux.workspace.v3": JSON.stringify(workspace) } };
}

// ── conversations ───────────────────────────────────────────────────────────

const at = (minute) => new Date(Date.UTC(2026, 10, 13, 9, minute, 0)).toISOString();

const LONG_PATH =
  "/home/dev/projects/billing-api/node_modules/.pnpm/@example+session-middleware@4.12.0_express@5.1.0/node_modules/@example/session-middleware/dist/esm/internal/redirect-guard.js";
const LONG_URL =
  "https://auth.example.com/oauth2/v1/authorize?client_id=0oa1b2c3d4e5f6g7h8i9&redirect_uri=https%3A%2F%2Fapp.example.com%2Fauth%2Fcallback&response_type=code&scope=openid%20profile%20email&state=Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0";

const CODE = `\`\`\`typescript
// src/auth/redirect.ts
export function safeRedirect(target: string | undefined, fallback = "/dashboard"): string {
  if (!target) return fallback;
  // Only same-origin paths. A protocol-relative URL ("//evil.example") parses as a path in naive checks.
  if (!target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\\\")) return fallback;
  const url = new URL(target, "https://placeholder.invalid");
  if (url.origin !== "https://placeholder.invalid") return fallback;
  if (url.pathname === "/login" || url.pathname.startsWith("/login/")) return fallback; // the loop itself
  return url.pathname + url.search + url.hash;
}
\`\`\``;

const TABLE = `| Route | Before | After | Notes |
|---|---|---|---|
| \`/login?next=/login\` | 302 → \`/login?next=/login\` (loop) | 302 → \`/dashboard\` | the reported bug |
| \`/login?next=//evil.example\` | 302 → \`//evil.example\` | 302 → \`/dashboard\` | open redirect, fixed too |
| \`/login?next=/settings/billing?tab=invoices\` | 302 → same | 302 → same | unchanged |
| \`/logout\` | 302 → \`/login\` | 302 → \`/login\` | unchanged |`;

const LOG = `$ pnpm vitest run src/auth
 ✓ src/auth/redirect.test.ts (14 tests) 23ms
 ✓ src/auth/session.test.ts (31 tests) 118ms
 ✓ src/auth/callback.test.ts (9 tests) 41ms

 Test Files  3 passed (3)
      Tests  54 passed (54)
   Start at  09:41:07
   Duration  1.32s (transform 402ms, setup 0ms, collect 610ms, tests 182ms)`;

function longConversation() {
  const e = [];
  let m = 0;
  const push = (speaker, text, tool) => e.push({ speaker, text, ...(tool ? { tool } : {}), timestamp: at(m++) });
  push("system", "<command-name>/clear</command-name>");
  push("user", `After signing in, some users bounce between /login and /dashboard forever. The browser eventually says "too many redirects". Can you find out why and fix it? Logs mention ${LONG_PATH}`);
  push("assistant", "I'll start by reading the login route and the session middleware it depends on.");
  push("tool", "src/routes/login.ts (148 lines)", "Read");
  push("tool", "src/auth/session.ts (212 lines)", "Read");
  push("tool", `${LONG_PATH} (90 lines)`, "Read");
  push("tool", "grep -rn \"next=\" src/ | head -40\nsrc/routes/login.ts:41:  const next = req.query.next as string;\nsrc/routes/login.ts:57:  res.redirect(next ?? \"/dashboard\");", "Bash");
  push(
    "assistant",
    `Found it. The login route trusts \`next\` verbatim, and the session middleware sends an unauthenticated request to \`/login?next=<current path>\`. When the session cookie is set on a different path than the one being checked, \`next\` becomes \`/login\` itself — so a signed-in user is redirected to the login page, which redirects back to \`next\`, which is the login page.\n\nThe identity provider's authorize URL is fine; it is only our own redirect that loops:\n\n${LONG_URL}\n\nHere is the guard I'd like to add:\n\n${CODE}`,
  );
  push("user", "Looks right. Also make sure we don't open-redirect to another site while you're in there.");
  push("assistant", "The guard above already refuses anything that is not a same-origin path, including protocol-relative URLs. Applying it and adding tests.");
  push("tool", "src/auth/redirect.ts — created (24 lines)", "Write");
  push("tool", "src/routes/login.ts — 2 lines changed\n-  res.redirect(next ?? \"/dashboard\");\n+  res.redirect(safeRedirect(next));", "Edit");
  push("tool", "src/auth/redirect.test.ts — created (96 lines)", "Write");
  push("tool", LOG, "Bash");
  push("system", "<system-reminder>The user may want a summary.</system-reminder>");
  push(
    "assistant",
    `All 54 auth tests pass. What changes for each kind of \`next\`:\n\n${TABLE}\n\nI did **not** touch the cookie path mismatch itself — that is what produces \`next=/login\` in the first place, and changing it logs everyone out once. Want me to fix that too, in a separate change?`,
  );
  push("user", "Yes, separately. Put it behind the release flag.");
  push("assistant", "Will do. I'll start a new branch for it so this fix can ship on its own.");
  return e;
}

function blockedConversation() {
  return [
    { speaker: "user", text: "Rotate the webhook signing secret and update the three consumers.", timestamp: at(30) },
    { speaker: "assistant", text: "I need to write the new secret to `config/webhooks.production.toml`, which is outside the folders you allowed.", timestamp: at(31) },
    { speaker: "tool", tool: "Edit", text: "config/webhooks.production.toml — waiting for permission", timestamp: at(32) },
  ];
}

function shortConversation() {
  return [
    { speaker: "user", text: "Make the price parser accept `1.234,56 €` as well as `€1,234.56`.", timestamp: at(40) },
    { speaker: "assistant", text: "Reading the current parser and its tests first.", timestamp: at(41) },
    { speaker: "tool", tool: "read", text: "src/lib/price.ts", timestamp: at(42) },
  ];
}

function transcriptFor(conversation) {
  const entries =
    conversation === "long" ? longConversation() : conversation === "blocked" ? blockedConversation() : conversation === "empty" ? [] : shortConversation();
  const bytes = JSON.stringify(entries).length;
  return {
    sessionId: conversation,
    entries,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: entries.length },
    perTurn: [],
    // The long one claims more on disk than was read, so LOAD EARLIER shows.
    totalBytes: conversation === "long" ? bytes * 40 : bytes,
    readBytes: bytes,
    status: {},
  };
}

// ── the terminal screen ─────────────────────────────────────────────────────

const ESC = "\x1b";
function screen(session) {
  const lines =
    session.kind === "terminal"
      ? [`${ESC}[32mdev@host${ESC}[0m:${ESC}[34m~/projects/billing-api${ESC}[0m$ git status --short`, " M src/routes/login.ts", "?? src/auth/redirect.ts", `${ESC}[32mdev@host${ESC}[0m:${ESC}[34m~/projects/billing-api${ESC}[0m$ `]
      : [
          `${ESC}[38;5;174m✻${ESC}[0m ${session.name}`,
          "",
          `${ESC}[1m●${ESC}[0m All 54 auth tests pass.`,
          "",
          session.status === "waiting" ? `${ESC}[33mDo you want to make this edit to webhooks.production.toml?${ESC}[0m` : "",
          session.status === "waiting" ? ` ${ESC}[36m❯ 1. Yes${ESC}[0m` : "",
          session.status === "waiting" ? "   2. Yes, and don't ask again this session" : "",
          session.status === "waiting" ? "   3. No, and tell Claude what to do differently" : "",
          "",
          "╭──────────────────────────────────────╮",
          "│ >                                    │",
          "╰──────────────────────────────────────╯",
        ];
  return Buffer.from(lines.join("\r\n"), "utf8");
}

// ── the websocket, by hand (server → client frames only) ────────────────────

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}
const sendText = (socket, value) => socket.writable && socket.write(frame(0x1, Buffer.from(JSON.stringify(value))));
const sendBytes = (socket, channel, bytes) => {
  if (!socket.writable) return;
  const id = Buffer.alloc(4);
  id.writeUInt32BE(channel, 0);
  socket.write(frame(0x2, Buffer.concat([id, bytes])));
};

function statusEvents() {
  const out = [];
  for (const s of SESSIONS) {
    if (!s.status) continue;
    const project = [P_API, P_WEB, P_SRV].find((p) => p.id === s.projectId);
    const targetId = project.serverId === LOCAL.id ? "local" : "dev@devbox";
    if (s.kind === "claude") {
      out.push({ targetId, sessionId: s.resume, cwd: project.folder, status: s.status, updatedAt: Date.UTC(2026, 10, 13, 9, 59) });
    } else if (s.kind === "pi") {
      out.push({ targetId, agent: "pi", sessionId: `pi-${s.id}`, status: s.status, updatedAt: Date.UTC(2026, 10, 13, 9, 58) });
    }
  }
  return out;
}

// ── the plugin ──────────────────────────────────────────────────────────────

/** `extra` answers commands this file does not — the desktop's (`fixture-desktop.mjs`). */
export function rmuxFixture(extra = {}) {
  const conns = new Map();
  const handles = new Map(); // handle id → session
  let nextConn = 1;

  const readBody = (req) =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
    });

  const channelOf = (value) => (typeof value === "string" && value.startsWith("__CHANNEL__:") ? Number(value.slice(12)) : null);

  const sessionByName = (name) =>
    SESSIONS.find((s) => name === s.id || name === `claude-${s.id}` || name === `pi-${s.id}` || name === `codex-${s.id}`);

  const draw = (session, args, conn) => {
    const channel = channelOf(args.output);
    const socket = conns.get(conn);
    if (socket && channel != null) setTimeout(() => sendBytes(socket, channel, screen(session)), 150);
  };

  const start = (args, conn) => {
    const session = sessionByName(String(args.sessionName ?? args.session ?? "")) ?? SESSIONS[0];
    const id = `fx-${session.id}`;
    handles.set(id, session);
    draw(session, args, conn);
    return { id };
  };

  const broadcast = (event, payload) => {
    for (const socket of conns.values()) sendText(socket, { event, payload });
  };

  const answer = async (cmd, args, conn) => {
    switch (cmd) {
      case "claude_transcript":
      case "pi_transcript":
      case "codex_transcript": {
        const session =
          SESSIONS.find((s) => s.resume && s.resume === args.session) ??
          SESSIONS.find((s) => s.kind === cmd.split("_")[0] && [P_API, P_WEB, P_SRV].some((p) => p.id === s.projectId && (p.folder === args.folder || p.folder === args.cwd)));
        return transcriptFor(session?.conversation ?? "empty");
      }
      case "claude_start":
      case "codex_start":
        // Attaching is waking.
        asleep.delete(String(args.sessionName ?? args.session ?? ""));
        return start(args, conn);
      case "pi_start":
      case "terminal_open":
        return start(args, conn);
      // A pane that remounted: same handle, its screen again. An unknown handle
      // fails, as it does for real, and the pane starts by name instead.
      case "claude_attach":
      case "terminal_attach": {
        const session = handles.get(args.id);
        if (!session) throw new Error(`no session ${args.id}`);
        draw(session, args, conn);
        return null;
      }
      case "claude_state":
      case "codex_state": {
        const s = handles.get(args.id);
        const waiting = s?.status === "waiting";
        return {
          prompt: waiting ? { question: "Do you want to make this edit?", choices: [], fingerprint: "fx" } : null,
          working: s?.status === "busy",
        };
      }
      case "claude_send":
        await new Promise((r) => setTimeout(r, 400));
        return null;
      case "host_sessions":
        return hostSessions(args.target ?? {}).map((r) => (asleep.has(r.name) ? { ...r, hibernated: true } : r));
      case "fs_home":
        return "/home/dev";
      case "fs_list":
        return listDir(String(args.path ?? "/"));
      case "fs_join":
        return joinPath(String(args.parent), String(args.name));
      case "fs_parent":
        return parentOf(String(args.path));
      case "fs_create_dir": {
        const path = String(args.path);
        const parent = parentOf(path);
        const name = path.slice(path.lastIndexOf("/") + 1);
        const siblings = DIRS.get(parent) ?? [];
        if (siblings.includes(name)) throw new Error(`cannot create ${path}: File exists`);
        DIRS.set(parent, [...siblings, name]);
        DIRS.set(path, []);
        return null;
      }
      case "model_profiles":
        return [
          { id: "p-kimi", name: "Kimi", kind: "claude", endpoint: "https://api.moonshot.example/anthropic", hasCredential: true, vars: [] },
          { id: "p-work", name: "Work subscription", kind: "claude", endpoint: null, hasCredential: true, vars: [] },
          { id: "p-openai", name: "OpenAI key", kind: "openai", endpoint: null, hasCredential: true, vars: [] },
        ];
      case "model_chains":
        return { chains: [], defaults: {} };
      case "host_overview":
        if (args.target?.host === "vpnbox") throw new Error("ssh: connect to host vpnbox port 22: Network is unreachable");
        await new Promise((r) => setTimeout(r, 300));
        return overview(args.target ?? {});
      case "metrics_sample": {
        metricsTick += 1;
        return {
          cpuPercent: metricsTick > 1 ? 23 + (metricsTick % 7) * 3 : null,
          memoryUsedBytes: 12.5 * 1024 ** 3,
          memoryTotalBytes: 32 * 1024 ** 3,
          loadAverage: 1.84,
          hostname: args.target?.host ? "devbox-01" : "web-host",
          uptimeSeconds: 86400 * 12,
          netRxBps: metricsTick > 1 ? 182_000 : null,
          netTxBps: metricsTick > 1 ? 41_000 : null,
          cores: 8,
        };
      }
      case "metrics_processes":
        return [
          { pid: 4211, name: "node (pi)", cpuPercent: 210, memoryPercent: 4.4 },
          { pid: 3120, name: "node (claude)", cpuPercent: 12, memoryPercent: 1.9 },
          { pid: 881, name: "postgres", cpuPercent: 8, memoryPercent: 3.1 },
          { pid: 1290, name: "rmux-agent", cpuPercent: 1.5, memoryPercent: 0.2 },
          { pid: 77, name: "sshd", cpuPercent: 0.3, memoryPercent: 0.1 },
        ];
      case "hibernate_auto":
        autoHours = args.afterHours ?? null;
        return null;
      case "hibernate_never":
        if (args.never) never.add(args.session);
        else never.delete(args.session);
        return null;
      case "session_hibernate":
        asleep.add(String(args.session));
        await new Promise((r) => setTimeout(r, 300));
        return null;
      case "session_wake":
        asleep.delete(String(args.session));
        await new Promise((r) => setTimeout(r, 300));
        return null;
      case "server_alias":
      case "claude_end_session":
      case "terminal_close":
        await new Promise((r) => setTimeout(r, 300));
        return null;
      case "claude_list_sessions":
      case "claude_list_all_sessions":
      case "pi_list_all_sessions":
      case "codex_list_all_sessions":
        return [];
      default:
        return Object.hasOwn(extra, cmd) ? await extra[cmd](args, broadcast) : null;
    }
  };

  const api = async (req, res, next) => {
    const url = req.url ?? "";
    if (url === "/api/sync") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(syncDoc()));
      return;
    }
    if (url === "/api/seed") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(seed()));
      return;
    }
    if (url.startsWith("/api/invoke/") && req.method === "POST") {
      const cmd = decodeURIComponent(url.slice("/api/invoke/".length));
      const args = await readBody(req);
      let result;
      try {
        result = await answer(cmd, args, req.headers["x-rmux-conn"]);
      } catch (e) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ message: e instanceof Error ? e.message : String(e) }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(result === null ? "" : JSON.stringify(result));
      return;
    }
    next();
  };

  const upgrade = (req, socket) => {
    if (!(req.url ?? "").startsWith("/api/ws")) return;
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = `fx-conn-${nextConn++}`;
    conns.set(conn, socket);
    const drop = () => conns.delete(conn);
    socket.on("close", drop);
    socket.on("error", drop);
    socket.on("data", (buf) => {
      if ((buf[0] & 0x0f) === 0x8) socket.end();
    });
    sendText(socket, { hello: { conn } });
    setTimeout(() => {
      for (const payload of statusEvents()) sendText(socket, { event: "claude-status", payload });
    }, 30);
  };

  /** What rmux-web injects into every page it serves (`crates/rmux-web/src/ui.rs`). */
  const META = '<meta name="rmux-shell" content="web">';
  const inject = (html) => html.replace(/<head>/i, `<head>\n    ${META}`);

  return {
    name: "rmux-mobile-fixture",
    transformIndexHtml: inject,
    configureServer(server) {
      server.middlewares.use(api);
      server.httpServer?.on("upgrade", upgrade);
    },
    // `vite preview` serves the *built* bundle — the artefact that ships — with
    // the same fake backend. The page is served the way rmux-web serves it:
    // `index.html` for every non-file path, with the shell meta injected.
    configurePreviewServer(server) {
      const outDir = join(server.config.root, server.config.build.outDir);
      server.middlewares.use(api);
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "/").split("?")[0];
        if (req.method !== "GET" || (path !== "/" && path !== "/index.html")) return next();
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(inject(readFileSync(join(outDir, "index.html"), "utf8")));
      });
      server.httpServer?.on("upgrade", upgrade);
    },
  };
}
