import { useRef, useState } from "react";

/**
 * The text of a file being edited. Saved on every keystroke, one write at a time and
 * always the newest text; after a refused save it is kept until `showFile`.
 */
export function useTextDraft(
  saved: string | null,
  /** Refuses when the file no longer holds `expected`. */
  write: (text: string, expected: string | null) => Promise<void>,
): { text: string; error: string | null; edit: (text: string) => void; showFile: () => void } {
  /** What is in the box while it differs from the file; `null` follows the file. */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The file's contents the draft started from, and the newest text to save. */
  const base = useRef<string | null>(null);
  const latest = useRef<string | null>(null);
  const saving = useRef(false);

  const save = async (text: string) => {
    if (latest.current === null) base.current = saved;
    latest.current = text;
    setDraft(text);
    if (saving.current) return;
    saving.current = true;
    try {
      let written: string | null = null;
      while (latest.current !== null && latest.current !== written) {
        written = latest.current;
        await write(written, base.current);
        base.current = written;
      }
      latest.current = null;
      setDraft(null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      saving.current = false;
    }
  };

  return {
    text: draft ?? saved ?? "",
    error,
    edit: (text) => void save(text),
    showFile: () => {
      latest.current = null;
      setDraft(null);
      setError(null);
    },
  };
}
