# Customizing how rmux looks

Three places, each winning over the one before it:

1. **Settings › Appearance › Theme**: theme, colours, fonts, background. Themes are saved in `~/.rmux/theme.toml`.
2. **Settings › Appearance › Sizes**: sizes.
3. **`~/.rmux/rmux.css`**: your own CSS. Edit it in Settings › Appearance › Your CSS or any editor; it applies when you save. In rmux-web there is no file, and your CSS is kept in the browser.

If a rule breaks the main window, open Settings (it never uses your CSS) and turn off **Apply my CSS**, or delete the file.

## Example

```css
:root {
  --text: #ffffff;
  --sidebar-row-height: 28px;
}
```

## Sizes

These apply to the new UI.

| Variable | Default | What it changes |
|---|---|---|
| `--sidebar-row-height` | 24px | Height of each server, project and session |
| `--sidebar-text-size` | 12px | Names in the sidebar; smaller text follows |
| `--sidebar-indent` | 20px | How far sessions sit in from their project |
| `--sidebar-server-gap` | 0px | Empty space above each server after the first |

The row height and text size are also scaled by **Text size** in the Theme tab.

## Colours and fonts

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

## Limits

- Text inside terminals and the code editor takes its colours from the theme, not from CSS.
- Files and fonts from the internet are blocked. Use fonts installed on your machine.
- CSS changes only how rmux looks. Shortcuts and features are in Settings.
- Variables are kept stable; class names are not, so prefer variables.
