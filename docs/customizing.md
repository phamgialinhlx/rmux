# Customizing rmux

Your preferences live in files in `~/.rmux`. The files always exist, and the Settings window always shows the same values: change either one and the other follows.

| File | What is in it | In Settings |
|---|---|---|
| `settings.json` | Every preference, with a comment explaining each, and which theme is on | Everywhere |
| `themes/*.css` | One file per theme, with every colour in it | **Edit CSS**, at the top of Theme |
| `rmux.css` | Your own styles, which win over every theme | **Edit CSS**, at the top of Theme and Sidebar |

Saving a file applies it at once. rmux keeps the last 30 versions of each; **Undo to…** above a file in Settings brings one back. They are in `~/.rmux/history`. In rmux-web there are no files, and settings are kept in the browser.

## settings.json

- Comments and trailing commas are allowed, and your comments are kept.
- Delete a line to go back to the default. rmux then lists it again with the default value.
- If there is a mistake, rmux keeps your current settings, does not touch the file, and Settings shows the line.
- Accounts, model profiles, passwords and tokens are never stored here, so the file is safe to share.

## Themes

Each theme is a file in `~/.rmux/themes`, the ones that come with rmux included. The file's name is the theme's name: `my-theme.css` is shown as "My Theme".

- **Make one:** copy a file under a new name, or choose **Duplicate** in Settings.
- **Share one:** send the file. Put a file you were sent in the folder and it appears in the list.
- **Go back:** choose **Reset** on a theme that comes with rmux, or delete its file and rmux writes the original again.
- rmux updates a theme that comes with it only if you have not changed the file.
- Colours are written as `#rrggbb`. With a mistake, that one colour stays as it was and Settings shows the line.
- A theme holds only colours, `color-scheme` (`light` or `dark`) and `--radius`. Anything else goes in `rmux.css`.

Themes saved by an older rmux are brought over from `theme.toml` the first time you start this version. That file is left as it was and is no longer used.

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

- In terminals and the code editor, only the `--terminal-…` variables listed in a theme file work, and only as `#rrggbb`.
- Files and fonts from the internet are blocked. Use fonts installed on your machine.
- Variables are kept stable; class names are not, so prefer variables.
