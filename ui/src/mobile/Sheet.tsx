import { useEffect, useRef, type ReactNode } from "react";

import { BackIcon, CloseIcon } from "./icons";

/**
 * A full-screen sheet on a phone, a centred panel on a tablet. The body is the
 * scrolling element and carries its own ceiling (CLAUDE.md: "Any list of
 * unknown length gets a ceiling, in the element that scrolls"), so a long
 * folder listing can never push the footer's button off the screen.
 *
 * `onBack` shows a back arrow (a step back inside the sheet); `onClose` always
 * shows ✕. Escape closes.
 */
export function Sheet({
  title,
  subtitle,
  onClose,
  onBack,
  footer,
  children,
  label,
  variant = "full",
}: {
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  onBack?: () => void;
  footer?: ReactNode;
  children: ReactNode;
  label?: string;
  /** `actions`: a bottom sheet of verbs on a phone, sized to its content. */
  variant?: "full" | "actions";
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Focus the sheet itself, not its first field: on a phone a focused input
    // raises the keyboard over what the operator came to read.
    ref.current?.focus();
  }, []);
  return (
    <div className="m-sheet-backdrop" data-variant={variant} onClick={onClose}>
      <div
        ref={ref}
        className="m-sheet"
        data-variant={variant}
        role="dialog"
        aria-modal="true"
        aria-label={label ?? title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="m-top m-sheet-top">
          {onBack && (
            <button type="button" className="m-icon-btn" onClick={onBack} aria-label="Previous step">
              <BackIcon />
            </button>
          )}
          <div className="m-heading">
            <h1 className="m-title">{title}</h1>
            {subtitle && <p className="m-subtitle"><span className="m-subtitle-text">{subtitle}</span></p>}
          </div>
          <button type="button" className="m-icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon />
          </button>
        </header>
        <div className="m-sheet-body">{children}</div>
        {footer && <footer className="m-sheet-foot">{footer}</footer>}
      </div>
    </div>
  );
}
