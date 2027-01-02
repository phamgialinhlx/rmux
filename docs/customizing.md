# Customizing rmux

Your preferences live in files in `~/.rmux`. The files always exist, and the Settings window always shows the same values: change either one and the other follows.

| File | What is in it | In Settings |
|---|---|---|
| `settings.json` | Every preference, with a comment explaining each | Everywhere |
| `theme.toml` | The chosen theme and your own colours | Theme |
| `rmux.css` | Your own styles, which win over everything else | **Edit CSS**, at the top of Theme and Sidebar |

Saving a file applies it at once. In rmux-web there are no files, and settings are kept in the browser.

## settings.json

- Comments and trailing commas are allowed, and your comments are kept.
- Delete a line to go back to the default. rmux then lists it again with the default value.
- If there is a mistake, rmux keeps your current settings, does not touch the file, and Settings shows the line.
- Accounts, model profiles, passwords and tokens are never stored here, so the file is safe to share.

## rmux.css

If a rule breaks the main window, open Settings (it never uses your CSS), choose **Edit CSS** and delete the rule.

### Example

```css
:root {
  --text: #ffffff;
  --sidebar-row-height: 28px;
}
```

### Sizes

These apply to the new UI. They are also settings, such as `sidebar.rowHeight`.

| Variable | Default | What it changes |
|---|---|---|
| `--sidebar-row-height` | 24px | Height of each server, project and session |
| `--sidebar-text-size` | 12px | Names in the sidebar; smaller text follows |
| `--sidebar-indent` | 20px | How far sessions sit in from their project |
| `--sidebar-server-gap` | 0px | Empty space above each server after the first |

The row height and text size are also scaled by **Text size** on the Theme page.

### Colours and fonts

Set by the theme. Setting one here overrides every theme.

| Variable | What it colours |
|---|---|
| `--text`, `--text-soft`, `--text-faint` | Main, secondary and faint text |
| `--accent` | Selection and highlights |
| `--app-bg`, `--panel-bg`, `--sidebar-bg` | Window, panels and sidebar |
| `--border`, `--border-strong`, `--hover` | Lines and hover |
| `--st-working`, `--st-blocked`, `--st-done`, `--st-idle` | Session states |
| `--radius` | Corner roundness |
| `--font-display`, `--font-mono` | Interface and monospace fonts |

### Limits

- Text inside terminals and the code editor takes its colours from the theme, not from CSS.
- Files and fonts from the internet are blocked. Use fonts installed on your machine.
- Variables are kept stable; class names are not, so prefer variables.
