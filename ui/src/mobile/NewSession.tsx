import { useCallback, useEffect, useMemo, useState } from "react";

import { api, type DirEntry, type ModelProfile, type ProfileChain, type ProfileKind, type TargetRef } from "../lib/api";
import { useWorkspace } from "../lib/workspace";
import type { SessionKind } from "../lib/workspace-model";
import { serverLabel } from "../lib/mobile-sessions";
import { folderNameProblem } from "../components/FolderBrowser";
import { PanelLoader } from "../components/PanelLoader";
import { Sheet } from "./Sheet";
import { ChevronIcon, FolderIcon, UpIcon } from "./icons";
import type { Reach } from "./live";

type Kind = Extract<SessionKind, "claude" | "codex" | "pi" | "terminal">;
type Step = "server" | "folder" | "kind" | "profile" | "permissions" | "name";

const KINDS: { kind: Kind; label: string; body: string }[] = [
  { kind: "claude", label: "Claude", body: "Claude Code, in this folder. Runs on the server; keeps going when you close this page." },
  { kind: "codex", label: "Codex", body: "OpenAI's Codex CLI, in this folder." },
  { kind: "pi", label: "pi", body: "The pi coding agent, in this folder." },
  { kind: "terminal", label: "Terminal", body: "A shell in this folder." },
];

/** The kind of model profile a session kind takes; pi and terminals take none. */
const PROFILE_KIND: Partial<Record<Kind, ProfileKind>> = { claude: "claude", codex: "openai" };

/** What "no profile" means — the provider the agent falls back to. Mirrors `ModelChoice`. */
const DEFAULT_PROVIDER: Record<ProfileKind, string> = {
  claude: "Anthropic (the host's own Claude login)",
  deepseek: "The host's own DeepSeek setup",
  openai: "The host's own Codex login",
};

function stepsFor(kind: Kind | null): Step[] {
  if (kind === "claude" || kind === "codex") return ["server", "folder", "kind", "profile", "permissions", "name"];
  return ["server", "folder", "kind", "name"];
}

const TITLE: Record<Step, string> = {
  server: "Which server",
  folder: "Which folder",
  kind: "What to start",
  profile: "Which model",
  permissions: "Permissions",
  name: "Name it",
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lastPart = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/**
 * Start a session from the phone — the same store actions the desktop's rail
 * uses (`createProject`, then `addSession` with the same per-kind options), so a
 * session made here is identical to one made there: a Claude session carries
 * `skipPermissions` and `modelProfile`, a Codex one `modelProfile` and
 * `bypassApprovals`, kept with the session and never as an app default.
 *
 * One question per screen: server → folder → kind → model → permissions →
 * name. The dangerous permission is never the default and explains itself only
 * once chosen.
 */
export function NewSession({
  reach,
  initialServer,
  onClose,
  onCreated,
}: {
  reach: Record<string, Reach>;
  initialServer?: string | null;
  onClose: () => void;
  onCreated: (sessionId: string) => void;
}) {
  const servers = useWorkspace((s) => s.servers);
  const projects = useWorkspace((s) => s.projects);
  const createProject = useWorkspace((s) => s.createProject);
  const addSession = useWorkspace((s) => s.addSession);

  const ordered = useMemo(
    () => [...servers].sort((a, b) => Number(b.id === "local") - Number(a.id === "local")),
    [servers],
  );

  const [serverId, setServerId] = useState<string | null>(initialServer ?? null);
  const [folder, setFolder] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind | null>(null);
  const [profile, setProfile] = useState<string | null>(null);
  const [profileName, setProfileName] = useState<string | null>(null);
  const [skip, setSkip] = useState(false);
  const [name, setName] = useState("");
  const [step, setStep] = useState<Step>(initialServer ? "folder" : "server");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The folder the browser is showing — what "Use" picks. */
  const [browse, setBrowse] = useState<{ path: string | null; loading: boolean }>({ path: null, loading: true });
  const onBrowse = useCallback((path: string | null, loading: boolean) => setBrowse({ path, loading }), []);

  const server = servers.find((s) => s.id === serverId);
  const steps = stepsFor(kind);
  const index = steps.indexOf(step);
  const next = () => setStep(steps[Math.min(index + 1, steps.length - 1)]!);
  const prev = index > 0 ? () => setStep(steps[index - 1]!) : undefined;

  const create = () => {
    if (!server || !folder || !kind) return;
    setBusy(true);
    setError(null);
    try {
      const projectId = createProject(server.id, folder);
      const label = name.trim() || undefined;
      const id =
        kind === "claude"
          ? addSession(projectId, "claude", { name: label, skipPermissions: skip, modelProfile: profile ?? undefined })
          : kind === "codex"
            ? addSession(projectId, "codex", { name: label, modelProfile: profile ?? undefined, bypassApprovals: skip || undefined })
            : addSession(projectId, kind, { name: label });
      onCreated(id);
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const where = [server ? serverLabel(server.target) : null, folder].filter(Boolean).join(" · ");

  return (
    <Sheet
      title="New session"
      subtitle={`${kind ? `${index + 1} of ${steps.length}` : `Step ${index + 1}`} · ${TITLE[step]}${where ? ` · ${where}` : ""}`}
      onClose={onClose}
      onBack={prev}
      footer={
        step === "name" ? (
          <>
            {error && (
              <p className="m-form-error" role="alert">
                Couldn't create it: {error}
              </p>
            )}
            <button type="button" className="m-btn m-btn-primary m-btn-wide" disabled={busy} onClick={create}>
              {busy ? "Creating…" : "Create"}
            </button>
          </>
        ) : step === "folder" ? (
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-wide"
            disabled={!browse.path || browse.loading}
            onClick={() => {
              if (!browse.path) return;
              setFolder(browse.path);
              setStep("kind");
            }}
          >
            {browse.loading ? "Listing…" : `Use ${browse.path ? lastPart(browse.path) || "/" : "this folder"}`}
          </button>
        ) : step === "profile" || step === "permissions" ? (
          <button type="button" className="m-btn m-btn-primary m-btn-wide" onClick={next}>
            Next
          </button>
        ) : undefined
      }
    >
      {step === "server" && (
        <ul className="m-choices" aria-label="Servers">
          {ordered.map((sv) => {
            const r = reach[sv.id];
            const unreachable = r && !r.ok && sv.id !== "local";
            return (
              <li key={sv.id}>
                <button
                  type="button"
                  className="m-choice"
                  aria-pressed={serverId === sv.id}
                  disabled={!!unreachable}
                  onClick={() => {
                    if (serverId !== sv.id) setFolder(null);
                    setServerId(sv.id);
                    setStep("folder");
                  }}
                  data-renderlint-ignore="button-text-wrap"
                  data-renderlint-reason="A choice is a label and a line explaining it."
                >
                  <span className="m-choice-text">
                    <span className="m-choice-label">{serverLabel(sv.target)}</span>
                    <span className="m-choice-body">
                      {sv.id === "local"
                        ? "the machine serving this page"
                        : unreachable
                          ? `not reachable from the web host — ${r.error}`
                          : "over ssh from the web host"}
                    </span>
                  </span>
                  {!unreachable && <ChevronIcon />}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {step === "folder" && server && (
        <FolderStep
          key={server.id}
          target={server.target}
          recents={projects.filter((p) => p.serverId === server.id && !p.running).map((p) => p.folder)}
          onChoose={(f) => {
            setFolder(f);
            setStep("kind");
          }}
          onBrowse={onBrowse}
        />
      )}

      {step === "kind" && (
        <ul className="m-choices" aria-label="Kind of session">
          {KINDS.map((k) => (
            <li key={k.kind}>
              <button
                type="button"
                className="m-choice"
                aria-pressed={kind === k.kind}
                onClick={() => {
                  if (kind !== k.kind) {
                    setProfile(null);
                    setProfileName(null);
                    setSkip(false);
                  }
                  setKind(k.kind);
                  setStep(stepsFor(k.kind)[3]!);
                }}
                data-renderlint-ignore="button-text-wrap"
                data-renderlint-reason="A choice is a label and a line explaining it."
              >
                <span className="m-choice-text">
                  <span className="m-choice-label">{k.label}</span>
                  <span className="m-choice-body">{k.body}</span>
                </span>
                <ChevronIcon />
              </button>
            </li>
          ))}
        </ul>
      )}

      {step === "profile" && kind && PROFILE_KIND[kind] && (
        <ProfileStep
          kind={PROFILE_KIND[kind]!}
          value={profile}
          onChange={(id, label) => {
            setProfile(id);
            setProfileName(label);
          }}
        />
      )}

      {step === "permissions" && kind && (
        <PermissionStep agent={kind === "codex" ? "codex" : "claude"} value={skip} onChange={setSkip} />
      )}

      {step === "name" && kind && (
        <div className="m-form">
          <label className="m-field">
            <span className="m-field-label">Name (optional)</span>
            <input
              className="m-text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={kind === "terminal" ? "shell" : folder ? lastPart(folder) : ""}
              spellCheck={false}
              autoComplete="off"
              enterKeyHint="done"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  create();
                }
              }}
            />
          </label>
          <dl className="m-summary">
            <dt>Server</dt>
            <dd>{server ? serverLabel(server.target) : "—"}</dd>
            <dt>Folder</dt>
            <dd className="m-mono">{folder}</dd>
            <dt>Kind</dt>
            <dd>{KINDS.find((k) => k.kind === kind)?.label}</dd>
            {PROFILE_KIND[kind] && (
              <>
                <dt>Model</dt>
                <dd>{profile ? (profileName ?? profile) : DEFAULT_PROVIDER[PROFILE_KIND[kind]!]}</dd>
                <dt>Permissions</dt>
                <dd className={skip ? "m-error" : undefined}>
                  {skip ? (kind === "codex" ? "Bypass approvals and sandbox" : "Skip permissions") : "Ask each time"}
                </dd>
              </>
            )}
          </dl>
        </div>
      )}
    </Sheet>
  );
}

/** Browse the server's folders and pick one; the folder on screen is what is chosen. */
function FolderStep({
  target,
  recents,
  onChoose,
  onBrowse,
}: {
  target: TargetRef;
  recents: string[];
  onChoose: (folder: string) => void;
  /** The folder on screen and whether a listing is in flight — the sheet's footer picks it. */
  onBrowse: (path: string | null, loading: boolean) => void;
}) {
  const [path, setPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(
    async (next: string) => {
      setLoading(true);
      setError(null);
      try {
        const listed = await api.fsList(target, next);
        setEntries(Array.isArray(listed) ? listed : []);
        setPath(next);
      } catch (e) {
        // Stay where we are: a permission error must not strand the operator.
        setError(errText(e));
      } finally {
        setLoading(false);
      }
    },
    [target],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .fsHome(target)
      .then((home) => !cancelled && void load(home))
      .catch((e) => {
        if (cancelled) return;
        setError(errText(e));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target, load]);

  useEffect(() => onBrowse(path, loading), [path, loading, onBrowse]);

  const folders = (entries ?? [])
    .filter((e) => e.kind === "directory" || e.kind === "symlink")
    .filter((e) => showHidden || !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));

  const enter = async (name: string) => {
    if (!path) return;
    try {
      void load(await api.fsJoin(path, name));
    } catch (e) {
      setError(errText(e));
    }
  };
  const up = async () => {
    if (!path) return;
    try {
      const parent = await api.fsParent(path);
      if (parent) void load(parent);
    } catch (e) {
      setError(errText(e));
    }
  };
  const createFolder = async () => {
    const clean = (newName ?? "").trim();
    const problem = folderNameProblem(clean);
    if (problem) {
      setCreateError(problem);
      return;
    }
    if (!path) return;
    setCreating(true);
    setCreateError(null);
    try {
      const child = await api.fsJoin(path, clean);
      // `mkdir`, not `mkdir -p`: the backend refuses an existing name.
      await api.fsCreateDir(target, child);
      setNewName(null);
      await load(child);
    } catch (e) {
      setCreateError(errText(e));
    } finally {
      setCreating(false);
    }
  };

  const uniqueRecents = [...new Set(recents)].slice(0, 8);

  return (
    <div className="m-folder">
      {uniqueRecents.length > 0 && (
        <section className="m-section">
          <h2 className="m-section-head">Recent on this server</h2>
          <ul className="m-choices m-choices-tight">
            {uniqueRecents.map((f) => (
              <li key={f}>
                <button
                  type="button"
                  className="m-choice"
                  onClick={() => onChoose(f)}
                  data-renderlint-ignore="button-text-wrap"
                  data-renderlint-reason="A folder is its name and its path."
                >
                  <FolderIcon />
                  <span className="m-choice-text">
                    <span className="m-choice-label">{lastPart(f)}</span>
                    <span className="m-choice-body m-mono">{f}</span>
                  </span>
                  <ChevronIcon />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="m-section">
        <h2 className="m-section-head">Browse</h2>
        <p className="m-path m-mono" aria-live="polite">
          {path ?? "finding your home folder…"}
        </p>
        <div className="m-toolbar">
          <button type="button" className="m-btn m-btn-small" onClick={() => void up()} disabled={loading || !path || path === "/"}>
            <UpIcon size={16} /> Up
          </button>
          <button type="button" className="m-btn m-btn-small" aria-pressed={showHidden} onClick={() => setShowHidden((v) => !v)}>
            {showHidden ? "Hide hidden" : "Show hidden"}
          </button>
          {newName === null && (
            <button
              type="button"
              className="m-btn m-btn-small"
              disabled={loading || !path}
              onClick={() => {
                setNewName("");
                setCreateError(null);
              }}
            >
              + New folder
            </button>
          )}
        </div>

        {newName !== null && (
          <div className="m-inline-form">
            <input
              className="m-text"
              autoFocus
              value={newName}
              disabled={creating}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={`new folder in ${path ? lastPart(path) || "/" : ""}`}
              aria-label="New folder name"
              spellCheck={false}
              autoComplete="off"
              enterKeyHint="done"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void createFolder();
                }
              }}
            />
            <div className="m-inline-actions">
              <button type="button" className="m-btn m-btn-primary" disabled={creating} onClick={() => void createFolder()}>
                {creating ? "Creating…" : "Create folder"}
              </button>
              <button
                type="button"
                className="m-btn"
                disabled={creating}
                onClick={() => {
                  setNewName(null);
                  setCreateError(null);
                }}
              >
                Cancel
              </button>
            </div>
            {createError && (
              <p className="m-form-error" role="alert">
                {createError}
              </p>
            )}
          </div>
        )}

        {error && (
          <p className="m-form-error" role="alert">
            {error}
          </p>
        )}

        {/* The scrolling element carries its own ceiling. */}
        <ul className="m-folder-list" aria-label="Folders" aria-busy={loading}>
          {loading && !entries ? (
            <li>
              <PanelLoader variant="rows" phase="Listing folders" detail={path ?? undefined} rows={5} />
            </li>
          ) : (
            folders.map((e) => (
              <li key={e.name}>
                <button type="button" className="m-folder-row" disabled={loading} onClick={() => void enter(e.name)}>
                  <FolderIcon />
                  <span className="m-folder-name">{e.name}</span>
                  {e.kind === "symlink" && <span className="m-folder-tag">link</span>}
                  <ChevronIcon />
                </button>
              </li>
            ))
          )}
          {entries && !loading && folders.length === 0 && !error && (
            <li className="m-folder-empty">No folders inside — use this one, or go up.</li>
          )}
        </ul>
      </section>

    </div>
  );
}

/** Profiles of this kind, read from the web host's own store. */
function ProfileStep({
  kind,
  value,
  onChange,
}: {
  kind: ProfileKind;
  value: string | null;
  onChange: (id: string | null, label: string | null) => void;
}) {
  const [profiles, setProfiles] = useState<ModelProfile[] | null>(null);
  const [chains, setChains] = useState<ProfileChain[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .modelProfiles()
      .then((all) => !cancelled && setProfiles((Array.isArray(all) ? all : []).filter((p) => (p.kind ?? "claude") === kind)))
      .catch((e) => {
        if (cancelled) return;
        setError(errText(e));
        setProfiles([]);
      });
    api
      .modelChains()
      .then((v) => !cancelled && setChains((v?.chains ?? []).filter((c) => (c.kind ?? "claude") === kind)))
      .catch(() => !cancelled && setChains([]));
    return () => {
      cancelled = true;
    };
  }, [kind]);

  if (profiles === null) return <PanelLoader variant="rows" phase="Reading model profiles" rows={3} />;

  const selected = profiles.find((p) => p.id === value);
  const chain = chains.find((c) => c.id === value);
  const nameOf = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;

  return (
    <div className="m-form">
      {error && (
        <p className="m-note-inline" role="status">
          The web host has no model profiles to offer ({error}). The session uses {DEFAULT_PROVIDER[kind].toLowerCase()}.
        </p>
      )}
      <ul className="m-choices" role="radiogroup" aria-label="Model">
        <li>
          <button
            type="button"
            className="m-choice"
            role="radio"
            aria-checked={value === null}
            aria-pressed={value === null}
            onClick={() => onChange(null, null)}
            data-renderlint-ignore="button-text-wrap"
            data-renderlint-reason="A choice is a label and a line explaining it."
          >
            <span className="m-choice-text">
              <span className="m-choice-label">Default</span>
              <span className="m-choice-body">{DEFAULT_PROVIDER[kind]}</span>
            </span>
          </button>
        </li>
        {profiles.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className="m-choice"
              role="radio"
              aria-checked={value === p.id}
              aria-pressed={value === p.id}
              onClick={() => onChange(p.id, p.name)}
              data-renderlint-ignore="button-text-wrap"
              data-renderlint-reason="A choice is a label and a line explaining it."
            >
              <span className="m-choice-text">
                <span className="m-choice-label">{p.name}</span>
                {/* The destination, stated: a profile's name proves nothing about its URL. */}
                <span className="m-choice-body m-mono">{p.endpoint ?? "default endpoint"}</span>
              </span>
            </button>
          </li>
        ))}
        {chains.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              className="m-choice"
              role="radio"
              aria-checked={value === c.id}
              aria-pressed={value === c.id}
              onClick={() => onChange(c.id, `Chain · ${c.name}`)}
              data-renderlint-ignore="button-text-wrap"
              data-renderlint-reason="A choice is a label and a line explaining it."
            >
              <span className="m-choice-text">
                <span className="m-choice-label">Chain · {c.name}</span>
                <span className="m-choice-body">{c.members.map(nameOf).join(" → ")}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {!error && profiles.length === 0 && chains.length === 0 && (
        <p className="m-note-inline">No profiles of this kind on the web host — add one in the desktop's Settings › Models.</p>
      )}
      {selected && (
        <p className="m-note-inline">
          Requests and {selected.hasCredential ? "this profile's token" : "the host's own login"} go to{" "}
          <span className="m-mono">{selected.endpoint ?? "the default endpoint"}</span>.
        </p>
      )}
      {chain && (
        <p className="m-note-inline">
          Starts on {nameOf(chain.members[0] ?? "")}. On a usage limit the host moves it to the next of{" "}
          {chain.members.map(nameOf).join(" → ")} and says so in the session. It never cycles back on its own.
        </p>
      )}
    </div>
  );
}

/** Safe by default; the dangerous choice explains its consequence only once chosen. */
function PermissionStep({ agent, value, onChange }: { agent: "claude" | "codex"; value: boolean; onChange: (skip: boolean) => void }) {
  return (
    <div className="m-form">
      <ul className="m-choices" role="radiogroup" aria-label="Permissions">
        <li>
          <button
            type="button"
            className="m-choice"
            role="radio"
            aria-checked={!value}
            aria-pressed={!value}
            onClick={() => onChange(false)}
            data-renderlint-ignore="button-text-wrap"
            data-renderlint-reason="A choice is a label and a line explaining it."
          >
            <span className="m-choice-text">
              <span className="m-choice-label">Ask each time</span>
              <span className="m-choice-body">
                {agent === "codex" ? "Codex asks before it runs commands." : "Claude asks before it edits files or runs commands."}
              </span>
            </span>
          </button>
        </li>
        <li>
          <button
            type="button"
            className="m-choice m-choice-danger"
            role="radio"
            aria-checked={value}
            aria-pressed={value}
            onClick={() => onChange(true)}
          >
            <span className="m-choice-text">
              <span className="m-choice-label">{agent === "codex" ? "Bypass approvals and sandbox" : "Skip permissions"}</span>
            </span>
          </button>
        </li>
      </ul>
      {value && (
        <p className="m-form-error" role="status">
          {agent === "codex"
            ? "Codex will run commands without asking and without its sandbox — full access to this machine and its network. Use it where you would be comfortable rebuilding the machine."
            : "Claude will edit files and run commands without asking. Use it where you would be comfortable rebuilding the machine."}
        </p>
      )}
    </div>
  );
}
