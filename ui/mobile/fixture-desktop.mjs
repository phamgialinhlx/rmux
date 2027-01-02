/**
 * Answers for the commands only the desktop UI calls — files, editor, git,
 * ports, docker, themes. Used by `vite.fixture.config.ts` (`pnpm dev:fixture`),
 * on top of `fixture-server.mjs`; the mobile fixture never loads it, so the
 * mobile renderlint run and its screenshots do not change.
 *
 * Edits are kept in memory and lost when the dev server restarts, except
 * the config files, which are real files in the temp folder. As in
 * `fixture-server.mjs`: every name here is invented — this repository is public.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Real files, so editing them in another program can be tried too. */
const CONFIG = join(tmpdir(), "rmux-fixture");
const seen = {};
const configFile = (name, external = false) => {
  const path = join(CONFIG, name);
  return { name, text: existsSync(path) ? readFileSync(path, "utf8") : null, path, external };
};
const themeFiles = () => (existsSync(join(CONFIG, "themes")) ? readdirSync(join(CONFIG, "themes")) : []).filter((f) => f.endsWith(".css") && !f.startsWith(".")).map((f) => `themes/${f}`);
let watching;
/** Edits made in another program, as the desktop app reports them. */
function watchConfig(broadcast) {
  clearInterval(watching);
  const names = () => new Set(["settings.json", "rmux.css", ...themeFiles(), ...Object.keys(seen)]);
  for (const name of names()) seen[name] ??= configFile(name).text;
  watching = setInterval(() => {
    for (const name of names()) {
      const now = configFile(name, true);
      if (now.text === (seen[name] ?? null)) continue;
      keepVersion(name, seen[name]);
      seen[name] = now.text;
      broadcast("config-changed", now);
    }
  }, 300);
  watching.unref();
}
/** name → [{ id, text }], newest first. In memory; the app keeps them on disk. */
const versions = {};
const changedAt = {};
function keepVersion(name, text, separate = false) {
  const before = changedAt[name] ?? 0;
  changedAt[name] = Date.now();
  if (!text?.trim() || versions[name]?.[0]?.text === text || (!separate && Date.now() - before < 20_000)) return;
  (versions[name] ??= []).unshift({ id: String(Date.now()), text });
}

const REDIRECT = `/** Where to send someone after they sign in. */
export function safeRedirect(target: string | undefined, fallback = "/dashboard"): string {
  if (!target) return fallback;
  // Only same-origin paths; "//evil.example" looks like one and is not.
  if (!target.startsWith("/") || target.startsWith("//")) return fallback;
  const url = new URL(target, "https://placeholder.invalid");
  if (url.pathname === "/login") return fallback; // the loop itself
  return url.pathname + url.search + url.hash;
}
`;
const LOGIN_OLD = `import { Router } from "express";
import { createSession } from "../auth/session";

export const login = Router();

login.post("/login", async (req, res) => {
  const next = req.query.next as string;
  await createSession(req, res);
  res.redirect(next ?? "/dashboard");
});
`;
const LOGIN_NEW = LOGIN_OLD.replace('"../auth/session";', '"../auth/session";\nimport { safeRedirect } from "../auth/redirect";').replace(
  'res.redirect(next ?? "/dashboard")',
  "res.redirect(safeRedirect(next))",
);

/** Relative path → contents. Every project root shows this same tree. */
const FILES = {
  ".gitignore": "node_modules\ndist\n.env\n",
  "README.md": "# billing-api\n\nInvoices, subscriptions and webhooks.\n\n```sh\npnpm install\npnpm dev\n```\n\n- [x] Fix the login redirect loop\n- [ ] Rotate the webhook signing secret\n",
  "package.json": '{\n  "name": "billing-api",\n  "private": true,\n  "scripts": {\n    "dev": "tsx watch src/server.ts",\n    "test": "vitest run"\n  }\n}\n',
  "config/webhooks.toml": '[signing]\nalgorithm = "sha256"\nrotate_after_days = 90\n',
  "scripts/seed.py": 'import json\n\nPLANS = ["free", "team", "enterprise"]\n\n\ndef seed(count: int = 10) -> list[dict]:\n    """Invented invoices for local development."""\n    return [{"id": i, "plan": PLANS[i % 3], "paid": i % 2 == 0} for i in range(count)]\n\n\nif __name__ == "__main__":\n    print(json.dumps(seed(), indent=2))\n',
  "src/server.ts": 'import express from "express";\nimport { login } from "./routes/login";\n\nconst app = express();\napp.use(login);\napp.listen(3000);\n',
  "src/auth/redirect.ts": REDIRECT,
  "src/auth/session.ts": "export async function createSession(_req: unknown, _res: unknown): Promise<void> {\n  // …\n}\n",
  "src/routes/login.ts": LOGIN_NEW,
  "src/routes/invoices.ts": 'export type Invoice = { id: number; total: number; currency: "EUR" | "USD" };\n',
  "test/redirect.test.ts": 'import { expect, test } from "vitest";\nimport { safeRedirect } from "../src/auth/redirect";\n\ntest("never returns to the login page", () => {\n  expect(safeRedirect("/login")).toBe("/dashboard");\n});\n',
};

const OLD_THEME = {
  name: "Harbour (copy)",
  black: "#0d1b2a", red: "#e76f51", green: "#8ab17d", yellow: "#e9c46a", blue: "#5fa8d3", magenta: "#b08ea2", cyan: "#62b6cb", white: "#cad2c5",
  brightBlack: "#5c6b7a", brightRed: "#f4a261", brightGreen: "#a7c99a", brightYellow: "#f2d78f", brightBlue: "#8cc4e4", brightMagenta: "#cbb0bf", brightCyan: "#8fd0df", brightWhite: "#f1faee",
  background: "#0d1b2a", foreground: "#e0e6ea", boldText: "#ffffff", selection: "#2b4560", cursor: "#e9c46a", accent: "#e76f51", working: "#e9c46a",
};

const ROOTS = ["/home/dev/projects/billing-api", "/home/dev/projects/storefront", "/srv/app", "/opt/ledger"];

const COMMITS = [
  ["9f2c1ab", "Guard post-login redirects", "Dana Example", 2],
  ["41d07ee", "Add rate limits to the export endpoint", "Sam Example", 26],
  ["c83b5f0", "Bump express to 5.1", "Dana Example", 51],
  ["07ae992", "Retry webhooks with backoff", "Kit Example", 98],
];

export function desktopAnswers() {
  const edited = new Map(); // absolute path → { text, version }
  let nextVersion = 2;
  let worktrees = 0;

  const textAt = (path) => {
    if (edited.has(path)) return edited.get(path);
    const root = ROOTS.find((r) => path.startsWith(`${r}/`));
    const text = root && FILES[path.slice(root.length + 1)];
    if (text === undefined) throw new Error(`cannot open ${path}: No such file or directory`);
    return { text, version: "1" };
  };

  const entries = () => {
    const entry = (path, kind, extra) => ({ path, kind, size: 0, version: "1", ignored: false, lazy: false, ...extra });
    const dirs = new Set();
    for (const path of Object.keys(FILES)) {
      const parts = path.split("/").slice(0, -1);
      parts.forEach((_, i) => dirs.add(parts.slice(0, i + 1).join("/")));
    }
    return [
      ...[...dirs].map((d) => entry(d, "dir")),
      entry("node_modules", "dir", { ignored: true, lazy: true }),
      ...Object.entries(FILES).map(([p, text]) => entry(p, "file", { size: text.length })),
    ];
  };

  /** Command → answer. A command missing here falls through to `null`. */
  return {
    fs_worktree_open: ({ root }) => ({
      id: ++worktrees,
      root,
      seq: 0,
      entries: entries(),
      scanned: true,
      truncated: false,
      watchLimited: false,
    }),
    fs_read: ({ path }) => ({ kind: "text", text: textAt(path).text }),
    fs_read_versioned: ({ path }) => {
      const { text, version } = textAt(path);
      return { content: { kind: "text", text }, version };
    },
    fs_write_versioned: ({ path, contents }) => {
      const version = String(nextVersion++);
      edited.set(path, { text: contents, version });
      return version;
    },
    fs_search: ({ root, query }) => {
      const needle = String(query?.text ?? "").toLowerCase();
      if (!needle) return [];
      return Object.entries(FILES).flatMap(([path, text]) =>
        text.split("\n").flatMap((line, i) => (line.toLowerCase().includes(needle) ? [{ path: `${root}/${path}`, line: i + 1, text: line }] : [])),
      );
    },

    git_branch: ({ folder }) =>
      folder === ROOTS[1]
        ? { branch: "main", ahead: 0, behind: 3, upstream: "origin/main" }
        : { branch: "fix/login-redirect", ahead: 2, behind: 0, upstream: "origin/fix/login-redirect" },
    git_repo: ({ folder }) => ({ root: folder }),
    git_status: () => ({
      branch: "fix/login-redirect",
      ahead: 2,
      behind: 0,
      upstream: "origin/fix/login-redirect",
      changes: [
        { path: "src/routes/login.ts", origPath: null, staged: ".", unstaged: "M" },
        { path: "src/auth/redirect.ts", origPath: null, staged: "A", unstaged: "." },
        { path: "test/redirect.test.ts", origPath: null, staged: "?", unstaged: "?" },
      ],
    }),
    git_log: () =>
      COMMITS.map(([short, subject, author, hoursAgo]) => ({
        sha: short.padEnd(40, "0"),
        short,
        author,
        subject,
        date: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
      })),
    git_commit_files: () => [{ path: "src/routes/login.ts", origPath: null, staged: "M", unstaged: "." }],
    git_file_diff: ({ path }) => ({
      path,
      oldText: path === "src/routes/login.ts" ? LOGIN_OLD : "",
      newText: FILES[path] ?? "",
      truncated: false,
    }),

    ports_discover: () => [
      { port: 3000, process: "node" },
      { port: 5432, process: "postgres" },
    ],
    ports_forwarded: () => [{ port: 3000, state: "active" }],
    docker_containers: () => ({
      containers: [
        { id: "a1b2c3", name: "billing-db", image: "postgres:17", status: "Up 3 days", running: true, cpu: 2.4, memory: 210 * 1024 ** 2, memoryLimit: 2 * 1024 ** 3, ports: "5432/tcp" },
        { id: "d4e5f6", name: "mailcatcher", image: "mailcatcher:latest", status: "Exited (0) 2 hours ago", running: false, cpu: null, memory: null, memoryLimit: null, ports: "" },
      ],
    }),
    // Documentation addresses (RFC 5737), not a real machine's.
    host_uplink: () => ({ localIp: "192.0.2.10", publicIp: "203.0.113.7", city: "Singapore", country: "SG", lat: 1.35, long: 103.82 }),
    host_children: () => [],
    host_hibernated: () => ({ hibernated: [] }),
    claude_fallback_log: () => ({ switches: [], bindings: [] }),
    ssh_config_hosts: () => [{ alias: "devbox", hostname: "devbox.example.com", user: "dev" }, { alias: "vpnbox" }],

    config_read: ({ name }, broadcast) => {
      watchConfig(broadcast);
      return configFile(name);
    },
    config_themes: (_args, broadcast) => {
      watchConfig(broadcast);
      return themeFiles().map((name) => configFile(name));
    },
    config_write: ({ name, text, expected, separate }, broadcast) => {
      if (configFile(name).text !== expected) throw new Error("The file was changed outside rmux, so this edit was not saved.");
      keepVersion(name, expected, separate);
      mkdirSync(dirname(join(CONFIG, name)), { recursive: true });
      writeFileSync(join(CONFIG, name), text);
      seen[name] = text;
      broadcast("config-changed", configFile(name));
      return configFile(name);
    },
    config_remove: ({ name, expected }, broadcast) => {
      if (!name.startsWith("themes/") || configFile(name).text !== expected) throw new Error("The file was changed outside rmux, so this edit was not saved.");
      keepVersion(name, expected, true);
      rmSync(join(CONFIG, name));
      seen[name] = null;
      broadcast("config-changed", configFile(name));
    },
    config_versions: ({ name }) => (versions[name] ?? []).map(({ id }) => ({ id })),
    config_version: ({ name, id }) => versions[name].find((v) => v.id === id).text,
    // One theme saved by an older rmux, to see it brought over.
    theme_legacy: () => ({ active: "Harbour (copy)", userThemes: [OLD_THEME], autoSwitch: false, lightName: "Catppuccin Latte", darkName: "Catppuccin Mocha" }),
  };
}
