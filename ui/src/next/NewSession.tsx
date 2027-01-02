import { CodexSessionPicker } from "../components/CodexSessionPicker";
import { PiSessionPicker } from "../components/PiSessionPicker";
import { QuickAdd } from "../components/QuickAdd";
import { useWorkspace } from "../lib/workspace";
import type { Project } from "../lib/workspace-model";

/** The kinds that ask something before they start; a terminal and dsh just open. */
export type NewKind = "claude" | "pi" | "codex";

/** Starts a session in a project, after the questions only the operator can answer. */
export function NewSessionDialog({
  kind,
  project,
  where,
  onClose,
}: {
  kind: NewKind;
  project: Project;
  /** The machine, as the sidebar names it. */
  where: string;
  onClose: () => void;
}) {
  const target = useWorkspace((s) => s.targetOfProject(project.id));
  const sessions = useWorkspace((s) => s.sessions);
  const addSession = useWorkspace((s) => s.addSession);
  const openSession = useWorkspace((s) => s.openSession);

  const start = (options: Parameters<typeof addSession>[2]) => {
    openSession(addSession(project.id, kind, { ...options, name: options?.name?.trim() || undefined }));
    onClose();
  };

  if (kind === "pi") {
    return <PiSessionPicker target={target} onCancel={onClose} onChoose={({ resume, cwd, name }) => start({ resume, cwd, name })} />;
  }
  if (kind === "codex") {
    return (
      <CodexSessionPicker
        target={target}
        onCancel={onClose}
        onChoose={({ resume, cwd, name, modelProfile, bypassApprovals }) =>
          start({ resume, cwd, name, modelProfile, bypassApprovals: bypassApprovals || undefined })
        }
      />
    );
  }
  return (
    <div
      className="fixed inset-0 z-[95] grid place-items-start justify-center pt-[9vh]"
      style={{ background: "color-mix(in srgb, var(--app-bg) 62%, transparent)" }}
      onClick={onClose}
    >
      <div className="window w-[min(560px,92vw)]" onClick={(e) => e.stopPropagation()}>
        <QuickAdd
          label={project.label}
          where={`${project.folder} on ${where}`}
          // Claude sessions only: another kind's profile would be refused by a Claude start.
          inheritedProfile={sessions.find((s) => s.projectId === project.id && s.kind === "claude" && s.modelProfile)?.modelProfile}
          busy={false}
          target={target}
          folder={project.folder}
          onCancel={onClose}
          onCreate={start}
        />
      </div>
    </div>
  );
}
