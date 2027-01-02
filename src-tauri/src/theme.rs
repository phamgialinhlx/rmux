//! Themes from before each was a file of its own: `~/.rmux/theme.toml`.
//!
//! Themes are now `~/.rmux/themes/*.css` (`config_file.rs`), and which one is on is
//! in `settings.json`. The UI reads the old file once, to bring over what somebody
//! saved (`ui/src/lib/theme-runtime.ts`). **It is never written**, so an older rmux
//! still finds it as it was.

use std::collections::BTreeMap;
use std::io::ErrorKind;

use serde::{Deserialize, Serialize};

/// The 22 colour values of one theme. No `name` — that is the map key on disk and
/// the `name` field once flattened for the UI.
///
/// `camelCase` so the field names match the TS `Theme` type and read the same in
/// the TOML file (`brightBlack`, `boldText`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeColors {
    pub black: String,
    pub red: String,
    pub green: String,
    pub yellow: String,
    pub blue: String,
    pub magenta: String,
    pub cyan: String,
    pub white: String,
    pub bright_black: String,
    pub bright_red: String,
    pub bright_green: String,
    pub bright_yellow: String,
    pub bright_blue: String,
    pub bright_magenta: String,
    pub bright_cyan: String,
    pub bright_white: String,
    pub background: String,
    pub foreground: String,
    pub bold_text: String,
    pub selection: String,
    pub cursor: String,
    pub accent: String,
    pub working: String,

    // Absent from a file written before the herdr themes.
    /// herdr's UI palette slots (`panelBg`, `surface0`, …). A map: the UI owns the
    /// list of slots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<BTreeMap<String, String>>,
    /// `"light"` or `"dark"`; absent → inferred from the background.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appearance: Option<String>,
    /// Corner radius in px; absent → the UI default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radius: Option<u32>,
}

/// A theme as it crosses to the UI: `name` plus its colours, flat — exactly the
/// shape of the TS `Theme` type.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedTheme {
    pub name: String,
    #[serde(flatten)]
    pub colors: ThemeColors,
}

/// What `theme.toml` held, in the shape the UI imports.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeState {
    /// The active theme's name. May name a built-in the UI holds, so it is *not*
    /// required to appear in `user_themes`.
    pub active: String,
    /// Only the operator's themes; the file never held the built-in ones.
    pub user_themes: Vec<NamedTheme>,
    /// Follow the OS light/dark appearance (herdr's `[theme] auto_switch`).
    /// When on, `light_name`/`dark_name` choose the theme and `active` is the
    /// fallback for when the appearance cannot be read.
    pub auto_switch: bool,
    pub light_name: String,
    pub dark_name: String,
}

/// `theme.toml` on disk.
#[derive(Debug, Deserialize)]
struct ThemeFile {
    #[serde(default = "default_active")]
    active: String,
    #[serde(default)]
    auto_switch: bool,
    #[serde(default = "default_light")]
    light_name: String,
    #[serde(default = "default_dark")]
    dark_name: String,
    #[serde(default)]
    themes: BTreeMap<String, ThemeColors>,
}

fn default_active() -> String {
    "Catppuccin Mocha".to_owned()
}

fn default_light() -> String {
    "Catppuccin Latte".to_owned()
}

fn default_dark() -> String {
    default_active()
}

fn parse(text: &str) -> Result<ThemeState, String> {
    let file: ThemeFile = toml::from_str(text).map_err(|e| format!("theme.toml could not be read: {e}"))?;
    Ok(ThemeState {
        active: file.active,
        user_themes: file.themes.into_iter().map(|(name, colors)| NamedTheme { name, colors }).collect(),
        auto_switch: file.auto_switch,
        light_name: file.light_name,
        dark_name: file.dark_name,
    })
}

/// What `theme.toml` holds, or nothing when this machine never had one. A file with
/// a mistake is an error rather than nothing, so it is tried again once it is fixed.
#[tauri::command]
pub fn theme_legacy() -> Result<Option<ThemeState>, String> {
    let home = dirs::home_dir().ok_or_else(|| "no home directory".to_string())?;
    match std::fs::read_to_string(home.join(".rmux").join("theme.toml")) {
        Ok(text) => parse(&text).map(Some),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("theme.toml could not be read: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const COLOURS: &str = r##"black = "#000000"
red = "#ff0000"
green = "#00ff00"
yellow = "#ffff00"
blue = "#0000ff"
magenta = "#ff00ff"
cyan = "#00ffff"
white = "#ffffff"
brightBlack = "#808080"
brightRed = "#ff8080"
brightGreen = "#80ff80"
brightYellow = "#ffff80"
brightBlue = "#8080ff"
brightMagenta = "#ff80ff"
brightCyan = "#80ffff"
brightWhite = "#ffffff"
background = "#101010"
foreground = "#e0e0e0"
boldText = "#ffffff"
selection = "#404040"
cursor = "#e0e0e0"
accent = "#ff0000"
working = "#ffaa00"
"##;

    #[test]
    fn a_theme_from_any_older_build_is_read() {
        // The first ones held 23 colours and nothing else.
        let first = parse(&format!("active = \"Mine\"\n\n[themes.Mine]\n{COLOURS}")).unwrap();
        assert_eq!(first.active, "Mine");
        assert_eq!(first.light_name, "Catppuccin Latte");
        let mine = &first.user_themes[0];
        assert_eq!((mine.name.as_str(), mine.colors.bright_black.as_str()), ("Mine", "#808080"));
        assert!(mine.colors.ui.is_none() && mine.colors.radius.is_none());

        let later = parse(&format!(
            "auto_switch = true\n[themes.Mine]\n{COLOURS}radius = 6\n[themes.Mine.ui]\npanelBg = \"#181825\"\n"
        ))
        .unwrap();
        assert!(later.auto_switch);
        assert_eq!(later.active, "Catppuccin Mocha");
        let mine = &later.user_themes[0].colors;
        assert_eq!(mine.radius, Some(6));
        assert_eq!(mine.ui.as_ref().unwrap()["panelBg"], "#181825");
    }

    #[test]
    fn a_file_with_a_mistake_is_an_error_not_an_empty_one() {
        assert!(parse("this is not = valid = toml").is_err());
    }
}
