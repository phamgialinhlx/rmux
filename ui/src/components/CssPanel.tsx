import { useTextDraft } from "../lib/text-draft";
import { saveUserCss, useUserCss } from "../lib/user-css";

const Problem = ({ children }: { children: string }) => (
  <p className="data text-[11px] leading-relaxed" role="alert" style={{ color: "rgb(var(--primary))" }}>
    {children}
  </p>
);

/** The operator's own stylesheet, `rmux.css`. */
export function CssPanel() {
  const file = useUserCss();
  const { text, error, edit, showFile } = useTextDraft(file.css, saveUserCss);

  return (
    <section className="flex max-w-[560px] flex-col gap-2">
      <p className="data text-[11px] leading-relaxed" style={{ color: "var(--text-soft)" }}>
        {file.path ? (
          <>
            Edit it here, or open <span style={{ color: "var(--text)", userSelect: "text" }}>{file.path}</span> in any editor. It wins over
            every other setting.
          </>
        ) : (
          "Kept in this browser. It wins over every other setting."
        )}
      </p>

      {file.error ? (
        <Problem>{`${file.error}. Fix the file, then come back to this window.`}</Problem>
      ) : (
        file.ready && (
          <textarea
            aria-label="Your CSS"
            value={text}
            spellCheck={false}
            rows={14}
            onChange={(e) => edit(e.target.value)}
            className="data inset w-full resize-y px-2 py-[6px] text-[11px] leading-relaxed outline-none"
            style={{ border: "var(--input-border-width, 1px) solid var(--input-border, var(--border-strong))", color: "var(--text)", background: "var(--input-bg, transparent)", minHeight: 140 }}
          />
        )
      )}
      {error && (
        <div className="flex items-start gap-2">
          <div className="flex-1">
            <Problem>{error}</Problem>
          </div>
          <button type="button" className="chip" onClick={showFile}>
            SHOW THE FILE
          </button>
        </div>
      )}
    </section>
  );
}
