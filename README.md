# Buzz Willem Viewer (`buzz-willem-viewer`)

One resizable side-panel viewer for Buzz that combines a **Pierre worktree diff viewer**, **native Wry browser**, **universal local file viewer**, **Markdown link decoration**, and **docked comment-to-chat**.

## Features

1. **Side-panel Diff Viewer (`@pierre/diffs` 1.6.4 + Shiki JS)**
   - Discovers every Git repository and linked worktree from the active chat's workspace Canvas (plus optional extra roots in Settings).
   - Compare **Working tree** (staged + unstaged + untracked), **Staged**, **Unstaged**, **Branch vs merge-base**, or **Compare refs**.
   - Opens diff sets shown in chat: both agent-emitted `[View diff](viewer://diff?...)` links and ```diff / ```patch fences in messages via a one-click **View diff** button.
   - Narrow-first layout: defaults to **Unified** below 760 px and **Split** at 760 px+, with a searchable file drawer below 880 px and an auto-docked file rail at 880 px+.
   - Click any diff line number or gutter `+` button to comment on those lines directly into chat.
   - Adds optional `ctx.agents.addInstructions` prompting agents to emit clickable diff and file links.

2. **Built-in Wry Browser (`ctx.browser.View`)**
   - Reuses Buzz's native macOS Tauri `wry` (`WKWebView`) with private storage, address bar, and navigation controls.
   - Registered as a catch-all at `order: 100` so Docs, GitHub, Builderlab, and specialized Buzz panels keep winning.
   - Blockcell chat links open in your system browser for managed sign-in. Under **Willem Viewer → Sites to open in your system browser**, you can add a hostname or a wildcard such as `*.example.com`.

3. **Markdown Link Decoration & Universal File Viewer**
   - Decorates relative/local Markdown links (`[file](./src/app.ts#L10-L25)`), `file://` URLs, bare prose file paths, diff links, and web URLs with subtle type badges.
   - Resolves relative paths safely against canonical workspace/worktree roots (blocking `..` traversal and symlink escapes).
   - Built-in renderers for **Diff/Patch**, **Markdown** (`ctx.conversation.ui.Markdown`), **PDF** (`pdfjs-dist` canvas + selectable text), **Local HTML** (sandboxed static `srcDoc`), **Code** (Shiki highlighting + `#L` jumps + line comments), **JSON** (collapsible tree), **CSV/TSV** (filterable table), **Images/SVG**, **Video/Audio**, and a clean metadata card for unknown binaries. Defaults to the **Wry browser** for web URLs.

4. **Docked Comment-to-Chat**
   - Normal flex sibling docked below the Wry browser, diff, or file view so expanding the draft resizes the live Wry webview without hiding it.
   - Inserts formatted context blocks (URL, file/line, optional quote, comment) straight into the originating chat's live composer draft (with automatic clipboard fallback when closed).

## Development

```sh
pnpm install
pnpm build
pnpm test
```

## Permissions

- `host.files: true` — read workspace files and resolve canonical directories for containment checks.
- `host.processes: ["git"]` — discover worktrees and compute diffs with `--no-pager`, `-c core.fsmonitor=false`, `-c core.quotepath=false`, and bounded output/timeouts.
