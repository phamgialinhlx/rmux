---
name: rmux
description: "Start and coordinate other coding agents (Claude, Codex, pi) and shells beside you in the operator's rmux window, through the `rmux` CLI — including role-based, domain-specific agents (`rmux spawn --role qa`, `rmux roles`) that each have their own instructions, tools and model profile. Use only when the user asks you to delegate, run work in parallel in another agent or terminal, hand work to a specialist role, or check on another rmux session — and only when RMUX_ENV=1. Do not use merely because a task could be parallelised."
---

<!-- rmux-managed -->

# rmux

rmux keeps every shell, Claude, Codex and pi session on this machine under a small
host daemon, and shows them in the operator's rmux window. The `rmux` CLI lets
you — an agent running inside one of those sessions — start another agent or a
shell beside you, prompt it, wait for it, read what it produced, and close it.

Before running any `rmux` command, check that you are inside an rmux session:

```bash
test "${RMUX_ENV:-}" = 1
```

If that fails, say you are not running inside rmux and stop. Do not try to
drive rmux sessions from outside one.

When the check passes, `rmux` is on your `PATH`. If it is not (some login
profiles reset `PATH`), use `"$RMUX_BIN"` instead — it is always set inside an
rmux session and points at the agent build that owns your session. Your own
session name is `$RMUX_SESSION`; `rmux whoami` prints it with the host and cwd.

## The commands

Every command prints JSON on stdout when it succeeds. A failure prints
`{"error":{"code":"…","message":"…"}}` on stderr and exits 1; a mistake in the
command line itself exits 2. **Read session names from the JSON you get back —
never guess or construct one.**

```bash
rmux whoami                                   # {"session":"claude-…","host":"…","cwd":"…"}
rmux list --json                              # every session: kind, status, cwd, parent, attached
rmux spawn --agent claude --name reviewer     # {"session":"claude-session-…","kind":"claude",…}
rmux spawn --role qa --prompt "Test the login flow"   # a domain-specific agent (see Roles)
rmux roles                                    # the roles defined for this project and for you
rmux spawn --agent shell --cwd "$PWD"         # a plain terminal
rmux prompt SESSION "text" --wait             # submit, then wait for it to finish
printf '%s' "$long_text" | rmux prompt SESSION - --wait   # long prompts via stdin
rmux wait SESSION --until done|blocked|idle|working --timeout 600
rmux read SESSION --lines 80                  # the terminal's recent output, as text
rmux read SESSION --source transcript --lines 10   # last messages of a Claude/pi conversation
rmux wait-output SESSION --regex 'tests? passed' --timeout 300
rmux keys SESSION esc                         # enter esc tab up down ctrl-c y n 1 2 …
rmux interrupt SESSION
rmux close SESSION                            # only sessions you spawned
rmux children                                 # who spawned what
rmux overview                                 # every session's RAM (whole process tree), status, idle time
rmux hibernate SESSION                        # end its agent to free RAM; the conversation is kept
rmux wake SESSION                             # bring a hibernated session back, resumed
rmux hibernate auto --after 24                # auto-hibernate idle agents (or --off); `hibernate never SESSION`
```

Statuses are `working`, `blocked` (a permission dialog or question is on its
screen), `idle`, and `unknown` (a plain terminal, or an agent rmux cannot read).

### Start an agent and hand it work

```bash
child=$(rmux spawn --agent claude --name tests --cwd "$PWD" | jq -r .session)
rmux prompt "$child" "Run the test suite and summarise the failures." --wait --timeout 900
rmux read "$child" --source transcript --lines 3
```

`spawn` returns only once the new agent is ready for input (default 30s,
`--timeout` to change). It defaults to **your** working directory. A spawned
session appears beside you in the operator's rmux window — they can see and
type into everything you start.

### Run a command in a terminal

```bash
term=$(rmux spawn --agent shell | jq -r .session)
rmux prompt "$term" "cargo test 2>&1 | tail -n 20"
rmux wait-output "$term" --regex 'test result' --timeout 600
rmux read "$term" --lines 40
```

`prompt` to a shell types the text and presses Enter. `wait` and
`prompt --wait` need an agent's status, so they are refused for a terminal —
use `wait-output` there.

## Roles: domain-specific agents

A **role** is an agent set up for one kind of work — a QA engineer, a DevOps
engineer, a UI developer — with its own instructions, and optionally its own
tools, MCP servers and **model profile** (so a UI role can run on a different
provider than you). Roles belong to **one project**: they are Markdown files in
`<project>/.rmux/roles/` (the project is the nearest folder with a `.git`), so
two projects can each have their own `qa`.

**You manage roles; the operator does not.** There is no role screen in the
app. When the operator says "set up a QA and a DevOps role for this project",
create them yourself with `rmux roles new`, writing real instructions for the
work, and show them what you wrote. The one thing the operator does in the app
is pick a session's model profile (key/token/provider) and restart it.

```bash
rmux roles                                     # this project's roles
rmux roles --json
rmux roles show qa                             # the file, front matter and instructions
rmux profiles                                  # model profiles this host has (names only)

# create — instructions from stdin, everything else optional
rmux roles new qa --description "Finds regressions before release" \
  --agent claude --profile "Work" --model sonnet \
  --tools "Read,Grep,Glob,Bash" --instructions - <<'MD'
You are the QA engineer on this project.
## What you own
- …
MD
rmux roles set qa --profile "DeepSeek"         # change some fields, keep the rest ("" clears one)
rmux roles rm qa

qa=$(rmux spawn --role qa --prompt "Review the checkout flow for regressions." | jq -r .session)
rmux wait "$qa" --until done --timeout 1800
rmux read "$qa" --source transcript --lines 5
```

- **Check `rmux roles` before spawning a generalist** for work a role covers,
  and give the role the task, not your whole context — it has its own
  instructions.
- A role decides its harness (`--agent claude|codex|pi`) and its profile; you
  don't pass `--agent` or `--profile` to `spawn` unless you mean to override
  them. Two sessions of one role are named `qa`, `qa-2`, …
- **Profiles:** name one from `rmux profiles` of the role's kind (claude roles
  take `claude` profiles, codex roles `openai`). If the list is empty, tell the
  operator to open rmux on their desktop once — it sends every profile to the
  server. Never put a key or token in a role file.
- `--tools`, `--disallowed-tools` and `--mcp` apply to Claude roles only.
  Instructions should say what the role owns, how it works, and what it hands
  back — not repeat the project's `CLAUDE.md`/`AGENTS.md`, which it still reads.
- Role files are part of the project: mention them to the operator so they can
  be committed and shared with the team.
- A restart from the app keeps the role and re-reads its file, so `roles set`
  takes effect on the role's next start.

## Memory: overview and hibernation

Coding agents hold a lot of RAM, and a server collects sessions nobody is using
this week. `rmux overview` lists every session with the memory of its whole
process tree. **Hibernating** a Claude, Codex or pi session ends its process
and keeps its conversation; opening it again — in the app, on the phone, with
`rmux attach` or `rmux wake` — starts it resumed on that conversation. Plain
terminals cannot hibernate (a shell's state cannot be resumed).

- Hibernate only what the operator asked for, or sessions you started and are
  done with for now. Never one that is working or waiting on someone.
- A hibernated session still shows in `rmux list --json` with status
  `hibernated`; `rmux wake` it before you `prompt` it.
- Auto-hibernation (`rmux hibernate auto --after HOURS`) is the operator's
  setting; change it only when asked. `rmux hibernate never SESSION` keeps one
  awake.

## Rules

- **Prefer `prompt --wait`.** It refuses with `agent_blocked` if the target has
  a dialog open, and it returns `agent_prompt_stalled` if nothing started within
  a few seconds. A timeout or stall does not prove the prompt was lost — read
  the session before you send it again.
- **Do not answer another agent's permission dialogs.** When a session is
  `blocked`, `read` it and tell the operator what it is asking. Only press keys
  into a dialog when the operator has told you the answer.
- **Never close what you did not create.** `close` refuses with `not_owner`
  unless the session descends from yours in `rmux children`. Do not reach for
  `--force` to get past that; ask the operator.
- **Use the names you were given.** `RMUX_SESSION` for yourself, the `session`
  field of a `spawn` response for a child. Names like `claude-session-…` are
  generated; do not predict them.
- **Do not grant more latitude than you have.** `--skip-permissions` is refused
  unless your own session was started with it, and even then use it only when
  the operator asked for it.
- **Do not stop rmux.** Never kill `rmux-agent` processes or the daemon; closing
  the sessions you started is all the cleanup there is.
- **Model profiles.** A child of your own kind starts on your profile; a role
  may name its own; `--profile NAME` picks one explicitly (a profile the
  operator set up in rmux, by name). If spawn says a profile is not on this
  host, tell the operator — do not substitute another.

---

Adapted from the Herdr agent skill (`skills/herdr/SKILL.md`, Apache-2.0,
https://github.com/herdrdev/herdr) for rmux's CLI.
