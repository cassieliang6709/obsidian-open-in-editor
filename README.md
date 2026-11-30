# Open Links in Editor (Obsidian Plugin)

Make `file://` links, `#L` line-number jumps, inline code paths, and web links clickable across Obsidian notes and third-party plugin views (such as [Claudian](https://github.com/YishenTu/claudian)).

![Clicking an inline code path ending in :90 in Obsidian opens links.test.js at line 90 in VS Code](docs/demo.gif)

## Why this plugin exists

If you use AI coding agents (Claude Code, Codex, Antigravity, Cursor) inside Obsidian, clicking local file links fails for three separate reasons:

1. **Plugin views skip external link interception.** Plugins that render Markdown via `MarkdownRenderer.render()` (for example, Claudian's chat panel) only intercept `[[wikilinks]]`. Clicking `<a href="file:///...">` falls back to Chromium's default navigation, which is silently blocked from Obsidian's `app://obsidian.md` origin.
2. **Obsidian 1.15.1 double-appends `#L` fragments.** In Obsidian's Electron main process, the `file://` URL parser strips `#L10-L20` after assigning the path variable and then appends the fragment again, turning `file:///path/foo.py#L10-L20` into an invalid path.
3. **OS default handlers miss code editors.** Even when `shell.openPath()` succeeds, macOS opens `.md` files in whatever Markdown viewer is registered and has no default handler for many source files.

`Open Links in Editor` intercepts these clicks at the window capture phase and routes every link cleanly without patching other plugins.

## What it handles

| Link / Path Type | Example | Default Action | Right-Click Menu |
| --- | --- | --- | --- |
| `file://` links | `[attn.py](file:///path/attn.py#L10-L20)` | Opens in configured editor at line 10 | Open in Editor, Reveal in Finder/Explorer, Copy Path |
| Bare absolute / home links | `[repo](~/work/project)` or `[f](/tmp/a.py)` | Opens in configured editor (instead of creating a broken note) | Same as above |
| Inline code paths | `` `~/work/app.py:42:5` `` or `` `.obsidian/plugins/...` `` | Plain click in Reading / plugin views; `Cmd/Ctrl+Click` in Live Preview | Same as above |
| Vault Markdown notes | `file://` or inline code pointing to an indexed `.md` / `.canvas` file | Opens in an Obsidian tab (`Alt/Option+Click` forces external editor) | Open in Editor, Open in Obsidian, Reveal, Copy Path |
| Web URLs | `https://...`, `http://...`, `www....` (links or inline code) | Opens in default browser (yields automatically if Web Viewer is enabled) | Open in Browser, Copy URL |
| Editor / desktop schemes | `vscode://`, `cursor://`, `windsurf://`, `antigravity://`, `zed://`, `mailto:` | Opens directly without Obsidian scheme warnings | Open External Link, Copy Link |

Inline `<code>` detection only activates when the path exists on disk or parses as a valid web URL. Ordinary code snippets like `/api/v1/users` or `foo/bar` are ignored.

## Supported Editors

Configure in **Settings -> Open Links in Editor**:

- **VS Code** (`vscode://file/...`)
- **Cursor** (`cursor://file/...`)
- **Windsurf** (`windsurf://file/...`)
- **Antigravity IDE** (`antigravity://file/...`)
- **Zed** (`zed://file/...`)
- **System Default App** (`shell.openPath`)

Optional toggles:

- Open Vault Markdown notes in Obsidian (`Alt/Option+Click` overrides to external editor)
- Clickable inline code paths & URLs
- Handle web links
- Custom CLI fallback path (used only if the editor URL scheme fails)

## Installation

### Manual install (zero build step)

1. Download `manifest.json` and `main.js` from this repository (or the latest GitHub Release).
2. Copy both files into `<YourVault>/.obsidian/plugins/open-links-in-editor/`.
3. Reload Obsidian and enable **Open Links in Editor** under **Settings -> Community Plugins**.

### Via BRAT

1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin.
2. Add `cassieliang6709/obsidian-open-in-editor` as a beta plugin.

## Development & Tests

Zero runtime dependencies and zero build toolchain. The entire plugin lives in `main.js` so anyone can audit it before enabling.

```bash
npm test
```

## License

MIT
