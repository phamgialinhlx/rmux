//! The keystrokes that drive Claude Code.
//!
//! This is the only module that knows how Claude's TUI is operated, kept apart so
//! the mapping is testable and so a change to its interface has exactly one place
//! to land.
//!
//! Two rules govern everything here, both learned expensively:
//!
//! 1. **Answer with the digit, not the arrow keys.** Selecting by pressing Down N
//!    times depends on where the highlight already is — and it moves on its own as
//!    Claude redraws. Pressing `2` selects option 2 no matter what is highlighted.
//! 2. **Send text and Enter as separate writes, and send multi-line as a real
//!    bracketed paste.** Appending `\r` to the body makes the TUI treat the whole
//!    thing as one chunk and swallow the newline; the message then sits in the
//!    composer, typed but never sent. Worse, modern Claude Code (2.x) *burst-
//!    detects* a fast multi-line write and collapses it into a `[Pasted text]`
//!    block on its own, with a paste window that outlives the inter-write settle —
//!    so a trailing `\r` is absorbed as one more pasted line rather than acting as
//!    submit. The fix is to make the paste explicit: wrap the multi-line body in a
//!    bracketed paste (`ESC[200~` … `ESC[201~`), so the end marker tells the TUI
//!    the paste is over and the following `\r` is unambiguously "submit".

/// Bytes to press one of Claude's numbered options.
///
/// The digit alone: Claude's dialogs commit immediately on digit-select, and
/// adding a newline would submit an extra empty line to whatever comes next.
pub fn choose(key: &str) -> Vec<u8> {
    key.as_bytes().to_vec()
}

/// Bytes to interrupt whatever Claude is doing.
pub const fn interrupt() -> &'static [u8] {
    // Escape. Claude prints "esc to interrupt" precisely because this is it.
    b"\x1b"
}

/// A message split into the writes needed to send it.
///
/// Returned as separate chunks — see rule 2 above. The caller must write them in
/// order, and should let the terminal settle between them.
pub fn send_message(text: &str) -> Vec<Vec<u8>> {
    if text.is_empty() {
        return Vec::new();
    }

    // Single-line: type it, then submit. Byte-identical to what has always worked
    // over the bridge, so the overwhelmingly common case cannot regress.
    if !text.contains('\n') {
        return vec![text.as_bytes().to_vec(), b"\r".to_vec()];
    }

    // Multi-line: a real bracketed paste with the newlines left literal, then a
    // separate `\r` to submit. This replaces the older `\n` → `\\\r` soft-newline
    // escape: Claude Code 2.x collapses a fast multi-line burst into a
    // `[Pasted text #N +k lines]` block on its own, and its paste window outlives
    // `SUBMIT_SETTLE`, so the trailing `\r` was being swallowed as one more pasted
    // line and the message sat in the composer unsent. A genuine bracketed paste
    // carries an explicit end marker (`ESC[201~`); after it, the `\r` is submit no
    // matter how long the paste took to render. Same mechanism `send_message_pi`
    // uses, and the same one Claude Code accepts for a real terminal paste.
    let mut paste = Vec::new();
    paste.extend_from_slice(b"\x1b[200~");
    paste.extend_from_slice(text.as_bytes()); // literal newlines, unescaped
    paste.extend_from_slice(b"\x1b[201~");
    vec![paste, b"\r".to_vec()]
}

/// A message split into the writes needed to send it to **pi**.
///
/// Now identical to [`send_message`]: single-line is text-then-Enter, multi-line
/// is a bracketed paste then Enter. The two diverged only while Claude used the
/// `\n` → `\\\r` soft-newline escape — which pi rendered as a literal backslash
/// and submitted at the first `\r`, cutting the message off at line one. Now that
/// Claude also sends multi-line as a real bracketed paste (because 2.x collapses a
/// fast multi-line burst into a paste block that eats the trailing `\r`), there is
/// one encoding. The branch on the `pi-`/`claude-` name prefix in the bridge is
/// kept so the two can diverge again if a future TUI needs it, but today both
/// resolve here.
///
/// This assumes pi honours bracketed paste, which nothing in this repo pins, so it
/// **must be live-verified** against a real `pi --tui-mode regular` session.
pub fn send_message_pi(text: &str) -> Vec<Vec<u8>> {
    send_message(text)
}

/// Bytes for one named key, as an orchestrating agent spells it.
///
/// The vocabulary of `rmux keys SESSION KEY...`: `enter`, `esc`, `tab`,
/// `shift-tab`, the arrows, `home`/`end`, `pgup`/`pgdn`, `backspace`, `delete`,
/// `space`, `ctrl-<letter>` (also written `ctrl+<letter>` or `c-<letter>`), and
/// any single character typed as itself (`y`, `n`, `2`). Names are matched
/// case-insensitively; a single character is sent exactly as given.
///
/// `None` for anything else, so a caller can validate **every** key before
/// writing any — half a key sequence delivered to a TUI is worse than none,
/// because the half that landed has already moved a highlight or dismissed a
/// dialog. Escape is [`interrupt`], the one definition of "stop Claude".
///
/// Arrows are sent in normal cursor mode (`ESC [ A`). Every TUI rmux drives
/// accepts that form in either cursor-key mode, which is why there is no second
/// table for application mode.
pub fn named(name: &str) -> Option<Vec<u8>> {
    // A single character is itself — checked before lowercasing, so `Y` stays `Y`.
    let mut chars = name.chars();
    if let (Some(c), None) = (chars.next(), chars.clone().next())
        && !c.is_control()
    {
        return Some(c.to_string().into_bytes());
    }

    let lower = name.to_ascii_lowercase();
    let bytes: &[u8] = match lower.as_str() {
        "enter" | "return" | "cr" => b"\r",
        "esc" | "escape" => interrupt(),
        "tab" => b"\t",
        "shift-tab" | "shift+tab" | "backtab" | "btab" => b"\x1b[Z",
        "up" => b"\x1b[A",
        "down" => b"\x1b[B",
        "right" => b"\x1b[C",
        "left" => b"\x1b[D",
        "home" => b"\x1b[H",
        "end" => b"\x1b[F",
        "pgup" | "pageup" | "page-up" => b"\x1b[5~",
        "pgdn" | "pagedown" | "page-down" => b"\x1b[6~",
        "backspace" | "bs" => b"\x7f",
        "delete" | "del" => b"\x1b[3~",
        "space" => b" ",
        _ => {
            let letter = lower
                .strip_prefix("ctrl-")
                .or_else(|| lower.strip_prefix("ctrl+"))
                .or_else(|| lower.strip_prefix("c-"))?;
            let mut it = letter.chars();
            let (Some(c), None) = (it.next(), it.next()) else { return None };
            return match c {
                'a'..='z' => Some(vec![c as u8 - b'a' + 1]),
                '[' => Some(vec![0x1b]),
                '\\' => Some(vec![0x1c]),
                ']' => Some(vec![0x1d]),
                _ => None,
            };
        }
    };
    Some(bytes.to_vec())
}

/// How long to wait between the text and the Enter that submits it.
///
/// The composer needs a moment to finish processing a paste before it will treat
/// a carriage return as "submit" rather than as part of the pasted content. This
/// delay is applied where the keys are *written* — never as a round trip from
/// somewhere else, which is what made the old design drop keystrokes on a slow
/// link.
pub const SUBMIT_SETTLE: std::time::Duration = std::time::Duration::from_millis(60);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_option_is_chosen_by_its_digit() {
        // Not by arrow keys: the highlight moves as Claude redraws, so a relative
        // selection lands on whatever happens to be highlighted at that instant.
        assert_eq!(choose("2"), b"2");
        assert_eq!(choose("10"), b"10");
    }

    #[test]
    fn choosing_does_not_append_a_newline() {
        // Claude commits on digit-select; an extra newline would be delivered to
        // whatever the dialog hands control to next.
        assert!(!choose("1").contains(&b'\r'));
        assert!(!choose("1").contains(&b'\n'));
    }

    #[test]
    fn a_message_is_sent_as_text_then_enter() {
        let writes = send_message("run the tests");

        assert_eq!(writes.len(), 2, "text and submit must be separate writes");
        assert_eq!(writes[0], b"run the tests");
        assert_eq!(writes[1], b"\r");
    }

    #[test]
    fn the_submit_is_never_folded_into_the_text() {
        // This is the "typed but not sent" bug: with the newline appended, the
        // TUI treats the whole thing as pasted content and the message sits in
        // the composer unsent.
        let writes = send_message("hello");
        assert!(!writes[0].ends_with(b"\r"), "the text chunk must not carry the submit");
    }

    #[test]
    fn a_multiline_message_is_a_bracketed_paste_then_enter() {
        // A fast multi-line write without an explicit paste end gets collapsed by
        // Claude 2.x into a `[Pasted text]` block whose paste window eats the
        // trailing `\r` — the message then sits in the composer unsent. A real
        // bracketed paste ends with `ESC[201~`, after which the `\r` is submit.
        let writes = send_message("first line\nsecond line");

        assert_eq!(writes.len(), 2, "the paste and the submit must be separate writes");
        assert!(writes[0].starts_with(b"\x1b[200~"), "must open bracketed paste");
        assert!(writes[0].ends_with(b"\x1b[201~"), "must close bracketed paste");
        // The newline survives verbatim inside the paste — never the old `\\\r`.
        assert!(writes[0].contains(&b'\n'), "the newline must survive verbatim");
        assert!(
            !writes[0].windows(2).any(|w| w == b"\\\r"),
            "must NOT use the old backslash-CR soft newline",
        );
        assert!(!writes[0].ends_with(b"\r"), "the paste chunk must not carry the submit");
        assert_eq!(writes[1], b"\r");
    }

    #[test]
    fn an_empty_message_sends_nothing() {
        // Submitting an empty composer would advance whatever Claude is showing.
        assert!(send_message("").is_empty());
    }

    #[test]
    fn interrupt_is_escape() {
        assert_eq!(interrupt(), b"\x1b");
    }

    #[test]
    fn named_keys_cover_the_orchestration_vocabulary() {
        assert_eq!(named("enter").unwrap(), b"\r");
        assert_eq!(named("ESC").unwrap(), interrupt());
        assert_eq!(named("tab").unwrap(), b"\t");
        assert_eq!(named("up").unwrap(), b"\x1b[A");
        assert_eq!(named("down").unwrap(), b"\x1b[B");
        assert_eq!(named("ctrl-c").unwrap(), vec![0x03]);
        assert_eq!(named("ctrl+d").unwrap(), vec![0x04]);
        assert_eq!(named("C-a").unwrap(), vec![0x01]);
        // A single character is itself, case preserved.
        assert_eq!(named("y").unwrap(), b"y");
        assert_eq!(named("Y").unwrap(), b"Y");
        assert_eq!(named("2").unwrap(), b"2");
    }

    #[test]
    fn an_unknown_key_name_is_refused_rather_than_typed() {
        // A misspelt key typed literally ("entr") would land in the composer as
        // text — refusing it is what lets the caller validate before writing.
        for bad in ["entr", "ctrl-", "ctrl-cc", "ctrl-1", "", "\u{7}"] {
            assert!(named(bad).is_none(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn a_single_line_pi_message_is_identical_to_the_claude_encoding() {
        // The common case must not regress: single-line already works over the
        // bridge, so pi's encoder has to produce exactly what it produces today.
        let pi = send_message_pi("run the tests");
        assert_eq!(pi, send_message("run the tests"));
        assert_eq!(pi, vec![b"run the tests".to_vec(), b"\r".to_vec()]);
    }

    #[test]
    fn an_empty_pi_message_sends_nothing() {
        assert!(send_message_pi("").is_empty());
    }

    #[test]
    fn a_multiline_pi_message_is_a_bracketed_paste_then_enter() {
        let writes = send_message_pi("first line\nsecond line");

        assert_eq!(writes.len(), 2, "the paste and the submit must be separate writes");
        // The body is one bracketed-paste chunk with the newline preserved
        // literally — never Claude's backslash-CR escape, which pi renders raw.
        assert!(writes[0].starts_with(b"\x1b[200~"), "must open bracketed paste");
        assert!(writes[0].ends_with(b"\x1b[201~"), "must close bracketed paste");
        assert!(writes[0].contains(&b'\n'), "the newline must survive verbatim");
        assert!(
            !writes[0].windows(2).any(|w| w == b"\\\r"),
            "pi must NOT get Claude's backslash-CR line break",
        );
        // The submit is its own write, so the paste is ingested first.
        assert_eq!(writes[1], b"\r");
        assert!(!writes[0].ends_with(b"\r"), "the paste chunk must not carry the submit");
    }
}
